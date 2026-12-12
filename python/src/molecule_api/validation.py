"""Molecule email, UUID and Pydantic resource validation helpers."""

import re
from dataclasses import dataclass
from typing import Literal

from pydantic import TypeAdapter, ValidationError

from molecule_api.js_values import JS_SPACE_CLASS

_EMAIL = re.compile(
    rf"[^{JS_SPACE_CLASS}@]+@[^{JS_SPACE_CLASS}@]+\.[^{JS_SPACE_CLASS}@]+"
)
_LOCAL_CHAR = rf'[^<>()\[\]\\.,;:{JS_SPACE_CLASS}@"]'
_STRICT_EMAIL = re.compile(
    rf'(?:(?:{_LOCAL_CHAR}+(?:\.{_LOCAL_CHAR}+)*)|(?:"[^\r\n\u2028\u2029]+"))@'
    rf"(?:\[?[0-9]{{1,3}}(?:\.[0-9]{{1,3}}){{3}}\]?|(?:[a-zA-Z0-9-]+\.)+[a-zA-Z]{{2,}})"
)
_UUID = re.compile(
    r"(?:[0-9a-f]{8}-[0-9a-f]{4}-[0-8][0-9a-f]{3}-[089ab][0-9a-f]{3}-[0-9a-f]{12}|ffffffff-ffff-ffff-ffff-ffffffffffff)",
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


def validate_utf16_limit(value: str, *, maximum: int) -> str:
    """Check a TypeScript string length limit without changing the text."""
    if len(value.encode("utf-16-le", "surrogatepass")) // 2 > maximum:
        raise ValueError(f"Too big: expected string to have <={maximum} characters")
    return value


def validate[T](
    schema: TypeAdapter[T], data: object, *, strict: bool | None = True
) -> T:
    """Validate against a Python resource schema."""
    return schema.validate_python(data, strict=strict)


def safe_parse[T](
    schema: TypeAdapter[T], data: object, *, strict: bool | None = True
) -> Valid[T] | Invalid:
    """Return a discriminated validation result."""
    try:
        return Valid(validate(schema, data, strict=strict))
    except ValidationError as error:
        return Invalid(error)


def get_valid_props[T](
    name: str, schema: TypeAdapter[T], props: object, *, strict: bool | None = True
) -> T:
    """Validate props and label any errors with the resource and field path."""
    try:
        return validate(schema, props, strict=strict)
    except ValidationError as error:
        issues = error.errors(
            include_url=False, include_context=False, include_input=False
        )
        messages = [
            f"{name}.{'.'.join(map(str, issue['loc']))}: {issue['msg']}"
            for issue in issues
        ]
        raise ValueError(", ".join(messages)) from None
