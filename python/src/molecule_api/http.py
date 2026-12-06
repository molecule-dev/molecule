"""Molecule HTTP error envelopes and common JSON normalization."""

from datetime import datetime

from fastapi.encoders import jsonable_encoder
from fastapi.responses import JSONResponse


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
