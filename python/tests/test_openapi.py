"""Document assembly, typed request validation, and wire handler semantics."""

import json
import os
import shutil
import subprocess
from pathlib import Path

import pytest
from pydantic import BaseModel, Field

from molecule_api.openapi import (
    RouteDefinition,
    add_route_to_doc,
    annotate_operation,
    attach_operation_source,
    create_openapi_handler,
    define_openapi,
    get_operation_source,
    resolve_ref,
    route_to_operation,
    validate_request,
)


class Query(BaseModel):
    quantity: int = Field(ge=1, description="Requested quantity")


def test_openapi_doc_normalizes_paths_and_typed_operation_metadata():
    doc = define_openapi(
        {
            "info": {"title": "Fixture", "version": "1.0.0"},
            "paths": {"/users/:id": {"get": {"responses": {}}}},
        }
    )
    assert doc["openapi"] == "3.1.0" and doc["components"]["securitySchemes"] == {}
    with pytest.raises(TypeError, match="info.title"):
        define_openapi({"info": {"version": "1"}})
    route: RouteDefinition = {
        "method": "post",
        "path": "/users/:id",
        "tags": ["Users"],
        "security": [],
        "request": {
            "params": {"type": "object", "properties": {"id": {"type": "string"}}},
            "query": Query,
            "body": {"type": "string"},
            "bodyContentType": "text/plain",
            "bodyDescription": "Fixture body",
        },
        "response": {
            201: {"description": "Created", "body": {"type": "object"}},
            204: None,
        },
    }
    operation = route_to_operation(route)
    assert operation["tags"] == ["Users"] and operation["security"] == []
    by_name = {p["name"]: p for p in operation["parameters"]}
    assert by_name["id"]["in"] == "path" and by_name["id"]["required"]
    assert by_name["quantity"]["description"] == "Requested quantity"
    assert operation["requestBody"] == {
        "required": True,
        "description": "Fixture body",
        "content": {"text/plain": {"schema": {"type": "string"}}},
    }
    assert operation["responses"]["201"]["description"] == "Created"
    assert add_route_to_doc(doc, route, operation) is doc
    assert set(doc["paths"]["/users/{id}"]) == {"get", "post"}
    assert annotate_operation(route, operation, doc) is operation
    assert get_operation_source(operation)["root"] is doc
    assert "source" not in json.loads(json.dumps(operation))
    assert validate_request(
        operation, {"params": {"id": "user"}, "query": {"quantity": "2"}, "body": "ok"}
    ) == {
        "success": True,
        "data": {
            "params": {"id": "user"},
            "query": {"quantity": 2},
            "headers": {},
            "body": "ok",
        },
    }


def test_openapi_validation_reports_paths_local_references_and_invalid_values():
    schema = {
        "type": "object",
        "required": ["name"],
        "properties": {
            "name": {"type": "string", "minLength": 2},
            "number": {"const": 1},
            "status": {"enum": ["draft", "done"]},
        },
        "additionalProperties": False,
    }
    root = {"components": {"schemas": {"a/b~c": schema}}}
    ref = "#/components/schemas/a~1b~0c"
    assert resolve_ref(root, ref) is schema
    assert resolve_ref(root, "https://example.org/schema") is None
    operation = route_to_operation(
        {
            "method": "post",
            "path": "/test",
            "request": {"body": {"$ref": ref}, "query": Query},
        }
    )
    attach_operation_source(operation, {"root": root, "query": Query})
    check = validate_request(
        operation,
        {
            "body": {"name": "a", "number": True, "status": "other", "extra": 0},
            "query": {},
        },
    )
    assert not check["success"]
    assert {
        (issue["in"], issue["path"], issue["code"]) for issue in check["errors"]
    } == {
        ("query", "quantity", "missing"),
        ("body", "name", "too_small"),
        ("body", "number", "invalid_literal"),
        ("body", "status", "invalid_enum_value"),
        ("body", "extra", "unrecognized_keys"),
    }
    raw = route_to_operation(
        {
            "method": "post",
            "path": "/test",
            "request": {"body": {"oneOf": [{"type": "number"}, {"type": "integer"}]}},
        }
    )
    assert validate_request(raw, {"body": 2})["errors"][0]["code"] == "invalid_union"
    assert validate_request(raw, {"body": 1.5})["success"] is True
    unresolved = route_to_operation(
        {
            "method": "post",
            "path": "/test",
            "request": {"body": {"$ref": "https://example.org/schema"}},
        }
    )
    assert (
        validate_request(unresolved, {"body": {}})["errors"][0]["code"]
        == "unresolved_ref"
    )


class Response:
    def __init__(self):
        self.headers, self.status_code, self.body = {}, None, None

    def set_header(self, key, value):
        self.headers[key] = value

    def end(self, body=None):
        self.body = body


def test_openapi_handler_preserves_get_head_and_method_error():
    specification = define_openapi({"info": {"title": "Fixture", "version": "1"}})
    handler = create_openapi_handler(specification, pretty=True)
    response = Response()
    handler({}, response)
    assert (
        response.status_code == 200
        and response.headers["Content-Type"] == "application/json; charset=utf-8"
    )
    assert json.loads(response.body) == specification and "\n  " in response.body
    response = Response()
    handler({"method": "HEAD"}, response)
    assert response.status_code == 200 and response.body is None
    response = Response()
    handler({"method": "post"}, response)
    assert response.status_code == 405 and response.headers["Allow"] == "GET, HEAD"


def test_openapi_document_validation_and_wire_responses_match_typescript():
    node = shutil.which("node")
    fixture = os.getenv("MOLECULE_TEST_OPENAPI_JS_DIR")
    if node is None or not fixture or not Path(fixture, "dist/index.js").is_file():
        pytest.skip("The exact TypeScript OpenAPI package and pinned Zod are required")
    ref = "#/components/schemas/a~1b~0c"
    spec = {
        "info": {"title": "Inventory", "version": "1.0"},
        "servers": [{"url": "https://inventory.example.test"}],
        "tags": [{"name": "Inventory"}],
        "components": {"schemas": {"a/b~c": {
            "type": "object",
            "properties": {
                "label": {"type": "string", "minLength": 2},
                "active": {"const": True},
            },
            "required": ["label", "active"],
            "additionalProperties": False,
        }}},
        "paths": {"/items/:id": {"get": {"responses": {"200": {"description": "OK"}}}}},
    }
    route = {
        "method": "patch", "path": "/items/:id", "tags": ["Inventory"],
        "operationId": "updateItem", "security": [],
        "request": {
            "params": {
                "type": "object", "properties": {"id": {"type": "string"}}, "required": ["id"],
            },
            "body": {"$ref": ref},
        },
        "response": {"204": None},
    }
    payloads = [
        {"params": {"id": "item"}, "body": {"label": "✅", "active": True}},
        {"params": {"id": "item"}, "body": {"label": "🌱", "active": True}},
        {"params": {}, "body": {"label": "a", "active": 1, "extra": True}},
        {"params": {"id": "item"}},
    ]
    document = define_openapi(spec)
    operation = route_to_operation(route)
    assert add_route_to_doc(document, route, operation) is document
    annotate_operation(route, operation, document)
    handler = create_openapi_handler(document, pretty=True)
    outcomes = []
    for method in ("GET", "HEAD", "POST"):
        response = Response()
        handler({"method": method}, response)
        outcomes.append([response.status_code, response.headers, response.body])
    assert get_operation_source(operation)["root"] is document
    typed_route = {**route, "request": {"query": Query}}
    typed_operation = annotate_operation(typed_route, route_to_operation(typed_route))
    valid_typed = validate_request(typed_operation, {"query": {"quantity": "2"}})
    invalid_typed = validate_request(typed_operation, {"query": {"quantity": 0}})
    assert not invalid_typed["success"]
    script = r"""
        import {readFileSync} from 'node:fs';
        import { z } from 'zod';
        import {
          addRouteToDoc, annotateOperation, createOpenApiHandler, defineOpenApi,
          getOperationSource, resolveRef, routeToOperation, validateRequest, zodToJsonSchema,
        } from './dist/index.js';
        const {spec, route, payloads, ref} = JSON.parse(readFileSync(0, 'utf8'));
        const document = defineOpenApi(spec);
        const operation = routeToOperation(route);
        if (addRouteToDoc(document, route, operation) !== document) throw Error('Expected the original document');
        annotateOperation(route, operation, document);
        if (getOperationSource(operation).root !== document) throw Error('Expected attached source');
        const handler = createOpenApiHandler(document, {pretty: true});
        const outcomes = [];
        for (const method of ['GET', 'HEAD', 'POST']) {
          const headers = {};
          const response = { setHeader(key, value) { headers[key] = value; }, end(body) { this.body = body; } };
          handler({method}, response);
          outcomes.push([response.statusCode, headers, response.body ?? null]);
        }
        const converted = zodToJsonSchema(z.object({ label: z.string() }));
        if (converted.$schema !== undefined || converted.properties.label.type !== 'string') throw Error('Zod schema not converted');
        const typedRoute = {...route, request: {query: z.object({quantity: z.coerce.number().int().min(1)})}};
        const typedOperation = annotateOperation(typedRoute, routeToOperation(typedRoute));
        const validTyped = validateRequest(typedOperation, {query: {quantity: '2'}});
        const invalidTyped = validateRequest(typedOperation, {query: {quantity: 0}});
        if (invalidTyped.success) throw Error('The typed request must reject a low quantity');
        process.stdout.write(JSON.stringify({
          document, operation, outcomes, resolved: resolveRef(document, ref),
          validation: payloads.map(payload => validateRequest(operation, payload)),
          validTyped, invalidPaths: invalidTyped.errors.map(issue => [issue.in, issue.path]),
        }));
    """
    result = subprocess.run(
        [node, "--input-type=module", "-e", script], cwd=fixture,
        input=json.dumps({"spec": spec, "route": route, "payloads": payloads, "ref": ref}),
        env={}, capture_output=True, text=True, timeout=15, check=False,
    )
    assert result.returncode == 0, "The original OpenAPI fixture did not complete"
    assert json.loads(result.stdout) == {
        "document": document, "operation": operation, "outcomes": outcomes,
        "resolved": resolve_ref(document, ref),
        "validation": [validate_request(operation, payload) for payload in payloads],
        "validTyped": valid_typed,
        "invalidPaths": [[issue["in"], issue["path"]] for issue in invalid_typed["errors"]],
    }
