"""Molecule email, UUID and Pydantic resource validation helpers."""

import re
from dataclasses import dataclass
from typing import Literal

from pydantic import TypeAdapter, ValidationError

_EMAIL = re.compile(r"[^\s@]+@[^\s@]+\.[^\s@]+")
_STRICT_EMAIL = re.compile(
    r'(?:(?:[^<>()\[\]\\.,;:\s@"]+(?:\.[^<>()\[\]\\.,;:\s@"]+)*)|(?:".+"))@'
    r"(?:\[?[0-9]{1,3}(?:\.[0-9]{1,3}){3}\]?|(?:[a-zA-Z0-9-]+\.)+[a-zA-Z]{2,})"
)
_UUID = re.compile(
    r"[0-9a-f]{8}-[0-9a-f]{4}-[0-5][0-9a-f]{3}-[089ab][0-9a-f]{3}-[0-9a-f]{12}",
    re.IGNORECASE | re.ASCII,
)


@dataclass(frozen=True)
class Valid[T]:
    data: T
    success: Literal[True] = True


@dataclass(frozen=True)
class Invalid:
    error: ValidationError
    success: Literal[False] = False


def is_email(value: str, strict: bool = False) -> bool:
    """Validate an email address against either Molecule pattern."""
    return (_STRICT_EMAIL if strict else _EMAIL).fullmatch(value) is not None


def is_uuid(value: str) -> bool:
    """Check the UUID versions and variants admitted by Molecule validation."""
    return _UUID.fullmatch(value) is not None


def validate[T](schema: TypeAdapter[T], data: object) -> T:
    """Validate against a Python resource schema."""
    return schema.validate_python(data, strict=True)


def safe_parse[T](schema: TypeAdapter[T], data: object) -> Valid[T] | Invalid:
    """Return a discriminated validation result."""
    try:
        return Valid(validate(schema, data))
    except ValidationError as error:
        return Invalid(error)


def get_valid_props[T](name: str, schema: TypeAdapter[T], props: object) -> T:
    """Validate props and label any errors with the resource and field path."""
    try:
        return validate(schema, props)
    except ValidationError as error:
        issues = error.errors(
            include_url=False, include_context=False, include_input=False
        )
        messages = [
            f"{name}.{'.'.join(map(str, issue['loc']))}: {issue['msg']}"
            for issue in issues
        ]
        raise ValueError(", ".join(messages)) from None
