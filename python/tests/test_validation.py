"""Verify Molecule email, UUID and typed resource validation behavior."""

import pytest
from pydantic import BaseModel, TypeAdapter, ValidationError

from molecule_api.validation import (
    get_valid_props,
    is_email,
    is_uuid,
    safe_parse,
    validate,
)


def test_email_patterns_and_uuid_versions():
    assert is_email("person+tag@sub.example.com", strict=True)
    assert is_email('"quoted local"@[192.168.3.8]', strict=True)
    assert is_email("person@examplé.ɔ")
    assert not is_email("person@examplé.ɔ", strict=True)
    for invalid in ("person @example.test", "person@@example.test", "person@"):
        assert not is_email(invalid)
    assert is_uuid("550E8400-E29B-11D4-A716-446655440000")
    assert is_uuid("00000000-0000-0000-0000-000000000000")
    assert not is_uuid("550e8400-e29b-71d4-a716-446655440000")
    assert not is_uuid("550e8400-e29b-11d4-1716-446655440000")


def test_resource_props_retain_typed_values_and_report_field_paths():
    class Address(BaseModel):
        country: str

    class Profile(BaseModel):
        address: Address
        age: int

    schema = TypeAdapter(Profile)
    payload = {"address": {"country": "EE"}, "age": 20}
    profile = get_valid_props("User", schema, payload)
    assert profile.address.country == "EE"
    assert safe_parse(schema, payload).data == profile
    invalid = {"address": {}, "age": "20"}
    assert not safe_parse(schema, invalid).success
    with pytest.raises(ValidationError):
        validate(schema, invalid)
    with pytest.raises(ValueError) as raised:
        get_valid_props("User", schema, invalid)
    assert "User.address.country: Field required" in str(raised.value)
    assert "User.age: Input should be a valid integer" in str(raised.value)
