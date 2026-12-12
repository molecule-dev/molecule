"""Verify Molecule email, UUID and typed resource validation behavior."""

import json
import shutil
import subprocess
from pathlib import Path

import pytest
from molecule_api.validation import (
    get_valid_props,
    is_email,
    is_uuid,
    safe_parse,
    validate,
)
from pydantic import BaseModel, TypeAdapter, ValidationError


def test_email_patterns_and_uuid_versions():
    assert is_email("person+tag@sub.example.com", strict=True)
    assert is_email('"quoted local"@[192.168.3.8]', strict=True)
    assert is_email("person@examplé.ɔ")
    assert not is_email("person@examplé.ɔ", strict=True)
    for invalid in ("person @example.test", "person@@example.test", "person@"):
        assert not is_email(invalid)
    assert is_uuid("550E8400-E29B-11D4-A716-446655440000")
    assert is_uuid("00000000-0000-0000-0000-000000000000")
    assert is_uuid("550e8400-e29b-71d4-a716-446655440000")
    assert is_uuid("ffffffff-ffff-ffff-ffff-ffffffffffff")
    assert not is_uuid("550e8400-e29b-91d4-a716-446655440000")
    assert not is_uuid("550e8400-e29b-11d4-1716-446655440000")
    assert not is_email("person\ufeff@example.test")
    assert is_email("person\u0085@example.test")
    assert not is_email('"quoted\u2028name"@example.test', strict=True)


@pytest.mark.skipif(
    shutil.which("node") is None, reason="Requires Node TypeScript loader"
)
def test_email_and_uuid_checks_match_original_typescript_exports():
    modules = (
        Path(__file__).resolve().parents[2] / "packages/api/utilities/validation/src"
    )
    sample = {
        "emails": [
            "",
            "person@example.test",
            "person@localhost",
            "person@examplé.ɔ",
            "person\ufeff@example.test",
            "person\u0085@example.test",
            '"name\rnext"@example.test',
            '"quoted name"@[192.168.1.1]',
            "user@@example.test",
            "person@1.2.3.4]",
            "person...name@example.test",
            "person@example.test\n",
            "person\u2028@example.test",
            "person@xn--test.example",
        ],
        "ids": [
            "",
            "550E8400-E29B-11D4-A716-446655440000",
            "00000000-0000-0000-0000-000000000000",
            "550e8400-e29b-71d4-a716-446655440000",
            "ffffffff-ffff-ffff-ffff-ffffffffffff",
            "550e8400-e29b-91d4-a716-446655440000",
            "550e8400-e29b-11d4-1716-446655440000",
        ],
    }
    program = (
        "import {readFileSync} from 'node:fs';"
        "const {isEmail}=await import(process.argv[1]);"
        "const {isUuid}=await import(process.argv[2]);"
        "const {emails,ids}=JSON.parse(readFileSync(0,'utf8'));"
        "console.log(JSON.stringify({emails:emails.map(x=>[isEmail(x),isEmail(x,true)]),"
        "ids:ids.map(x=>isUuid(x))}));"
    )
    result = subprocess.run(
        [
            "node",
            "--input-type=module",
            "--experimental-strip-types",
            "-e",
            program,
            (modules / "isEmail.ts").as_uri(),
            (modules / "isUuid.ts").as_uri(),
        ],
        input=json.dumps(sample),
        text=True,
        capture_output=True,
        check=True,
        timeout=15,
    )
    assert json.loads(result.stdout) == {
        "emails": [
            [is_email(email), is_email(email, strict=True)]
            for email in sample["emails"]
        ],
        "ids": [is_uuid(id) for id in sample["ids"]],
    }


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
    assert validate(TypeAdapter(int), "20", strict=None) == 20
    assert safe_parse(TypeAdapter(int), "20", strict=False).data == 20
    with pytest.raises(ValueError) as raised:
        get_valid_props("User", schema, invalid)
    assert "User.address.country: Field required" in str(raised.value)
    assert "User.age: Input should be a valid integer" in str(raised.value)
