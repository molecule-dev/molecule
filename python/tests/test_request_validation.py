"""Verify validation dependencies and envelopes on generated ASGI routes."""

import json
import os
import subprocess
from pathlib import Path
from typing import Annotated, Literal
from uuid import uuid4

import pytest
from fastapi import Depends, Request
from fastapi.testclient import TestClient
from molecule_api.bond import BondRegistry
from molecule_api.bonds.asgi_body_parser import AsgiBodyParser
from molecule_api.bonds.simple_i18n import SimpleI18n
from molecule_api.bonds.sqlite import SQLitePool
from molecule_api.request_validation import (
    IdParams,
    PaginationQuery,
    SearchQuery,
    ValidateOptions,
    ValidationResult,
    ValidationSchema,
    error,
    paginated,
    success,
    validate,
    validate_body,
    validate_params,
    validate_query,
)
from molecule_api.server import create_app
from pydantic import BaseModel, Field


class Payload(BaseModel):
    count: int


def test_route_validation_coerces_inputs_and_supports_custom_errors():
    bonds = BondRegistry()
    bonds.bond("database", SQLitePool(":memory:"))
    bonds.bond("body-parser", AsgiBodyParser())
    app = create_app(bonds)
    validate_all = validate(
        ValidationSchema(body=Payload, params=IdParams, query=SearchQuery)
    )
    custom = ValidateOptions(
        status=422, body=lambda issues: {"issues": [item["field"] for item in issues]}
    )

    @app.post("/items/{id}")
    def item(
        request: Request, parsed: Annotated[ValidationResult, Depends(validate_all)]
    ):
        assert request.state.validated_input is parsed
        assert request.state.body == parsed.body.model_dump(by_alias=True)
        assert request.state.params == parsed.params.model_dump(by_alias=True)
        assert request.state.query == parsed.query.model_dump(by_alias=True)
        return success(parsed)

    @app.get("/query")
    def listing(
        parsed: Annotated[
            ValidationResult, Depends(validate_query(PaginationQuery, custom))
        ],
    ):
        return success(parsed.query)

    @app.get("/item-id/{id}")
    def path_only(
        parsed: Annotated[ValidationResult, Depends(validate_params(IdParams))],
    ):
        return success(parsed.params)

    @app.post("/body")
    def body_only(parsed: Annotated[ValidationResult, Depends(validate_body(Payload))]):
        return success(parsed.body)

    class PublishedPayload(BaseModel):
        slug: str = Field(pattern=r"^[a-z]+$")
        edition: Literal["first", "second"] = "first"
        formats: list[str] = Field(
            default_factory=lambda: ["print", "digital"], min_length=2
        )

    @app.post("/slug")
    async def slug(request: Request):
        await validate_body(PublishedPayload)(request)
        return success(request.state.body)

    with TestClient(app) as client:
        item_id = str(uuid4())
        response = client.post(
            f"/items/{item_id}?page=2&q=example&unused=1",
            json={"count": "4", "ignored": True},
        )
        assert response.status_code == 200
        content = response.json()["data"]
        assert content["body"] == {"count": 4} and content["params"] == {"id": item_id}
        assert content["query"] == {
            "page": 2,
            "perPage": 20,
            "order": "desc",
            "q": "example",
        }
        invalid = client.post("/items/invalid?page=-1", json={"count": "invalid"})
        assert invalid.status_code == 400
        assert invalid.json()["error"] == "Validation failed"
        assert [issue["field"] for issue in invalid.json()["errors"]] == ["count"]
        assert invalid.json()["errors"][0]["code"] == "invalid_type"
        bad_path = client.get("/item-id/invalid")
        assert (
            bad_path.status_code == 400
            and bad_path.json()["errors"][0]["field"] == "id"
        )
        assert client.get(f"/item-id/{item_id}").json() == {"data": {"id": item_id}}
        upper = item_id.upper()
        assert client.get(f"/item-id/{upper}").json() == {"data": {"id": upper}}
        assert (
            client.get("/item-id/550e8400-e29b-91d4-a716-446655440000").status_code
            == 400
        )
        assert client.get("/query?page=0x2&perPage=3e1").json()["data"]["perPage"] == 30
        assert client.get("/query?page=2&page=3").json() == {"issues": ["page"]}
        custom_error = client.get("/query?perPage=101")
        assert custom_error.status_code == 422 and custom_error.json() == {
            "issues": ["perPage"]
        }
        assert client.post("/body", data={"count": "7"}).json() == {
            "data": {"count": 7}
        }
        assert client.post("/slug", json={"slug": "entry", "role": "admin"}).json() == {
            "data": {"slug": "entry", "edition": "first", "formats": ["print", "digital"]}
        }
        malformed = client.post(
            "/slug", json={"slug": "Entry", "edition": "third", "formats": []}
        )
        assert malformed.status_code == 400 and malformed.json() == {
            "error": "Validation failed",
            "errors": [
                {
                    "field": "slug",
                    "message": "Invalid string: must match pattern /^[a-z]+$/",
                    "code": "invalid_format",
                },
                {
                    "field": "edition",
                    "message": 'Invalid option: expected one of "first"|"second"',
                    "code": "invalid_value",
                },
                {
                    "field": "formats",
                    "message": "Too small: expected array to have >=2 items",
                    "code": "too_small",
                },
            ],
        }
        translator = SimpleI18n()
        translator.add_translations("en", {"validation": {"failed": "Invalid request"}})
        bonds.bond("i18n", translator)
        assert client.get("/item-id/invalid").json()["error"] == "Invalid request"


def test_resource_response_helpers():
    assert paginated([1, 2], 7, 2, 2) == {
        "data": [1, 2],
        "pagination": {
            "page": 2,
            "perPage": 2,
            "total": 7,
            "totalPages": 4,
            "hasMore": True,
        },
    }
    assert error("Invalid request") == {"error": "Invalid request"}
    assert error("Invalid request", []) == {"error": "Invalid request", "errors": []}


def test_pagination_api_outputs_match_pinned_zod():
    path = os.getenv("MOLECULE_TEST_ZOD_JS_DIR")
    if path is None:
        pytest.skip("Set MOLECULE_TEST_ZOD_JS_DIR to Zod 4.6.7")
    cases = [
        {},
        {
            "page": "0x2",
            "perPage": "3e1",
            "sort": "",
            "order": "asc",
            "ignored": "extra",
        },
        {"page": ""},
        {"page": "1_1"},
        {"page": "Infinity"},
        {"page": "0.5"},
        {"page": "9007199254740992"},
        {"page": "-9007199254740992"},
        {"perPage": "9007199254740992"},
        {"perPage": "101"},
        {"page": ["1", "2"], "sort": ["first", "second"]},
        {"order": "invalid"},
    ]
    oracle = """
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
const require = createRequire(process.argv[1]);
if (require('zod/package.json').version !== '4.6.7') throw new Error('Unexpected Zod version');
const {z} = require('zod');
const schema = z.object({
  page: z.coerce.number().int().positive().default(1),
  perPage: z.coerce.number().int().positive().max(100).default(20),
  sort: z.string().optional(), order: z.enum(['asc', 'desc']).default('desc'),
});
const cases = JSON.parse(readFileSync(0, 'utf8'));
console.log(JSON.stringify(cases.map(data => {
  const result = schema.safeParse(data);
  if (result.success) return [200, {data: result.data}];
  return [400, {error: 'Validation failed', errors: result.error.issues.map(issue => ({
    field: issue.path.join('.'), message: issue.message, code: issue.code,
  }))}];
})));
"""
    result = subprocess.run(
        ["node", "--input-type=module", "-e", oracle, str(Path(path) / "oracle.mjs")],
        input=json.dumps(cases),
        text=True,
        capture_output=True,
        check=True,
        timeout=15,
    )
    bonds = BondRegistry()
    bonds.bond("database", SQLitePool(":memory:"))
    app = create_app(bonds)

    @app.get("/paginated")
    def read(
        parsed: Annotated[ValidationResult, Depends(validate_query(PaginationQuery))],
    ):
        return success(parsed.query)

    with TestClient(app) as client:
        for inputs, (status, body) in zip(
            cases, json.loads(result.stdout), strict=True
        ):
            response = client.get("/paginated", params=inputs)
            assert (response.status_code, response.json()) == (status, body)
