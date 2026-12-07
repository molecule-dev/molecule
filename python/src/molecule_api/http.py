"""Molecule HTTP error envelopes and common JSON normalization."""

import re
from datetime import datetime
from typing import TypedDict

from fastapi import Request
from fastapi.encoders import jsonable_encoder
from fastapi.responses import JSONResponse
from pydantic import BaseModel, ValidationError


class ApiError(Exception):
    """An expected resource failure with a client-facing localization key."""

    def __init__(
        self,
        status: int,
        key: str,
        message: str,
        *,
        headers: dict[str, str] | None = None,
    ) -> None:
        super().__init__(message)
        self.status = status
        self.key = key
        self.headers = headers

    def response(self) -> JSONResponse:
        """Serialize the resource error envelope."""
        return JSONResponse(
            {"error": str(self), "errorKey": self.key},
            status_code=self.status,
            headers=self.headers,
        )


def json_response(data: object, status: int = 200) -> JSONResponse:
    """Use the same UTC timestamp representation on every database provider."""
    return JSONResponse(
        jsonable_encoder(
            data,
            custom_encoder={
                datetime: lambda value: value.isoformat(
                    timespec="milliseconds"
                ).replace("+00:00", "Z"),
            },
        ),
        status_code=status,
    )


async def parse_resource_input[T: BaseModel](
    request: Request, model: type[T], *, validation_key: str, message: str
) -> T:
    """Validate input after authentication and return its resource error envelope."""
    try:
        return model.model_validate_json(await request.body())
    except ValidationError as error:
        raise ApiError(400, validation_key, message) from error


class ResourcePage(TypedDict):
    limit: int
    offset: int


def resource_pagination(
    request: Request,
    *,
    default_limit: int = 20,
    max_limit: int = 500,
) -> ResourcePage:
    """Resolve bounded page coordinates used by the polymorphic resource routes."""

    def integer(name: str, fallback: int) -> int:
        value = request.query_params.get(name, "").lstrip()
        digits = re.match(r"[+-]?[0-9]+", value)
        return (int(digits[0][:22]) or fallback) if digits is not None else fallback

    return {
        "limit": min(max_limit, max(1, integer("limit", default_limit))),
        "offset": min(2**31 - 1, max(0, integer("offset", 0))),
    }
