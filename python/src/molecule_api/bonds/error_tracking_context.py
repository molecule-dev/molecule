"""Normalize scopes shared by local logs and remote error events."""

from contextvars import ContextVar
from typing import cast
from urllib.parse import urlsplit, urlunsplit

from molecule_api.bonds.structured_logging import safe_value
from molecule_api.error_tracking import ErrorContext, ErrorUser


class ErrorScope:
    def __init__(self) -> None:
        self._user: ContextVar[ErrorUser | None] = ContextVar(
            "molecule_error_user", default=None
        )

    def set_user(self, user: ErrorUser | None) -> None:
        self._user.set(user.copy() if user is not None else None)

    def fields(self, context: ErrorContext | None) -> dict[str, object]:
        scope: ErrorContext = context or {}
        fields: dict[str, object] = dict(scope)
        user = scope.get("user", self._user.get())
        if user:
            fields["user"] = user
        if request := scope.get("request"):
            details = dict(request)
            if url := request.get("url"):
                try:
                    parsed = urlsplit(url)
                    host = parsed.netloc.rsplit("@", 1)[-1]
                    details["url"] = urlunsplit(
                        (parsed.scheme, host, parsed.path, "", "")
                    )
                except ValueError:
                    details.pop("url", None)
            fields["request"] = details
        return cast(dict[str, object], safe_value(fields))
