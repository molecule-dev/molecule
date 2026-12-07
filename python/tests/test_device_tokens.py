"""Verify issuance, expiry, usage recording, and atomic device token rotation."""

from datetime import UTC, datetime, timedelta
from importlib.resources import files
from uuid import uuid4

import pytest
from molecule_api.database import DataStore
from molecule_api.resources.device_tokens import (
    DeviceTokens,
    constant_time_equal,
    hash_plaintext_token,
    resource,
)
from pydantic import ValidationError


def test_device_token_description_has_the_expected_storage_fields():
    assert (resource.name, resource.table_name) == (
        "DeviceAuthToken",
        "device_auth_tokens",
    )
    schema = resource.schema.model_json_schema()
    assert set(schema["required"]) == {
        "device_id",
        "hashed_token",
        "masked",
        "scopes",
        "version",
    }
    assert (
        schema["additionalProperties"] is False
        and "last_used_ip" in schema["properties"]
    )
    valid = {
        "device_id": "fixture-device",
        "hashed_token": "fixture-digest",
        "masked": "dvt_…0000",
        "scopes": ["status:read"],
        "version": 1,
        "last_used_ip": None,
    }
    assert "fixture-digest" not in repr(resource.schema.model_validate(valid))
    with pytest.raises(ValidationError):
        resource.schema.model_validate({**valid, "plaintext": "fixture"})


async def test_device_token_lifecycle(resource_database):
    pool = resource_database
    await pool.open()
    try:
        schema = (
            files("molecule_api")
            .joinpath("schemas", "device_auth_tokens.sql")
            .read_text(encoding="utf-8")
        )
        await pool.migrate([schema])
        store = DataStore(pool)
        tokens = DeviceTokens(store)
        device_id = str(uuid4())
        issued = await tokens.issue(
            device_id, scopes=["status:read"], prefix="dvt_test_"
        )
        record = issued.token
        assert record["masked"].startswith("dvt_test_…")
        if not constant_time_equal(
            record["hashed_token"], hash_plaintext_token(issued.plaintext)
        ):
            pytest.fail("Persisted digest did not match the device credential")
        if issued.plaintext in repr(
            await store.find_one("device_auth_tokens", id=record["id"])
        ):
            pytest.fail("The database stored a plaintext device credential")
        assert (await tokens.verify(issued.plaintext))["id"] == record["id"]
        await tokens.record_use(record["id"], "203.0.113.1")
        await tokens.record_use(record["id"], "")
        assert (await tokens.list(device_id))[0]["last_used_ip"] == "203.0.113.1"
        assert await tokens.list(str(uuid4())) == []
        rotated = await tokens.rotate(record["id"])
        assert await tokens.verify(issued.plaintext) is None
        assert (await tokens.verify(rotated.plaintext))["scopes"] == ["status:read"]
        with pytest.raises(LookupError):
            await tokens.rotate(record["id"])
        await tokens.revoke(rotated.token["id"])
        assert await tokens.verify(rotated.plaintext) is None
        expired = await tokens.issue(
            device_id, expires_at=datetime.now(UTC) - timedelta(seconds=1)
        )
        assert await tokens.verify(expired.plaintext) is None
    finally:
        await pool.close()
