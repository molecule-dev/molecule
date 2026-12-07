"""Verify validation dependencies and envelopes on generated ASGI routes."""

from typing import Annotated
from uuid import uuid4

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
from pydantic import BaseModel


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

    with TestClient(app) as client:
        item_id = str(uuid4())
        response = client.post(
            f"/items/{item_id}?page=2&q=example", json={"count": "4"}
        )
        assert response.status_code == 200
        content = response.json()["data"]
        assert content["body"] == {"count": 4} and content["params"] == {"id": item_id}
        assert content["query"] == {
            "page": 2,
            "perPage": 20,
            "sort": None,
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
