"""Verify issuance, expiry, usage recording, and atomic device token rotation."""

import json
import re
import subprocess
from datetime import UTC, datetime, timedelta
from importlib.resources import files
from pathlib import Path
from shutil import which
from uuid import uuid4

import pytest
from pydantic import ValidationError

from molecule_api.database import DataStore
from molecule_api.resources.device_tokens import (
    DEFAULT_PREFIX,
    MASKED_TAIL_LENGTH,
    PLAINTEXT_BYTES,
    DeviceTokens,
    constant_time_equal,
    generate_plaintext_token,
    hash_plaintext_token,
    mask_plaintext_token,
    resource,
)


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


def test_device_token_utilities_and_schema_match_original_typescript():
    node = which("node")
    source = (
        Path(__file__).resolve().parents[2]
        / "packages/api/resources/device-auth-token/src"
    )
    if not node or not source.is_dir():
        pytest.skip("Node and the original device credential utilities are required")
    fixtures = ["fixture", "dvt_test_demo🌐😃💡", "demo_\ud800", "iot_dev_a\0", ""]
    run = subprocess.run(
        [
            node,
            "--input-type=module",
            "-e",
            """
            import { readFileSync } from 'node:fs';
            const base = process.argv[1];
            const tokens = await import(base + '/utilities.ts');
            const { resource } = await import(base + '/resource.ts');
            const fixtures = JSON.parse(readFileSync(0, 'utf8'));
            const generated = Array.from({ length: 4 }, () => tokens.generatePlaintextToken('fixture_'));
            console.log(JSON.stringify({
              constants: [tokens.DEFAULT_PREFIX, tokens.PLAINTEXT_BYTES, tokens.MASKED_TAIL_LENGTH],
              cases: fixtures.map(value => [tokens.hashPlaintextToken(value), tokens.maskPlaintextToken(value),
                tokens.maskPlaintextToken(value, ''), tokens.constantTimeEqual(value, value),
                tokens.constantTimeEqual(value, value + '\\0')]),
              format: generated.every(value => /^fixture_[A-Za-z0-9_-]{43}$/.test(value)),
              distinct: new Set(generated).size === generated.length,
              schema: [resource.name, resource.tableName, resource.schema.additionalProperties,
                Object.keys(resource.schema.properties).sort(), [...resource.schema.required].sort()],
            }));
            """,
            source.as_uri(),
        ],
        input=json.dumps(fixtures),
        text=True,
        capture_output=True,
        check=True,
        timeout=15,
        env={},
    )
    minted = [generate_plaintext_token("fixture_") for _ in range(4)]
    schema = resource.schema.model_json_schema()
    assert {
        "constants": [DEFAULT_PREFIX, PLAINTEXT_BYTES, MASKED_TAIL_LENGTH],
        "cases": [
            [
                hash_plaintext_token(value),
                mask_plaintext_token(value),
                mask_plaintext_token(value, ""),
                constant_time_equal(value, value),
                constant_time_equal(value, value + "\0"),
            ]
            for value in fixtures
        ],
        "format": all(
            re.fullmatch(r"fixture_[A-Za-z0-9_-]{43}", value) for value in minted
        ),
        "distinct": len(set(minted)) == len(minted),
        "schema": [
            resource.name,
            resource.table_name,
            schema["additionalProperties"],
            sorted(schema["properties"]),
            sorted(schema["required"]),
        ],
    } == json.loads(run.stdout)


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
        legacy = await tokens.issue(device_id, scopes=["status:read"])
        await store.update(
            "device_auth_tokens",
            {"scopes": '["status:read",true,42]'},
            id=legacy.token["id"],
        )
        expected = ["status:read", "true", "42"]
        assert (await tokens.verify(legacy.plaintext))["scopes"] == expected
    finally:
        await pool.close()
