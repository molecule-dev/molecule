"""Exercise API-key storage and rotation through the registered ASGI resource."""

import asyncio
import json
import subprocess
from datetime import UTC, datetime, timedelta
from pathlib import Path
from shutil import which
from uuid import uuid4

import pytest
from pydantic import ValidationError

from molecule_api.bond import BondRegistry
from molecule_api.resources.api_keys import (
    ApiKeys,
    constant_time_equal,
    hash_plaintext_token,
    mask_plaintext_token,
    resource,
)
from molecule_api.server import API_KEY, create_app


def test_api_key_resource_schema_requires_metadata_and_hides_digests():
    assert (resource.name, resource.table_name) == ("ApiKey", "api_keys")
    schema = resource.schema.model_json_schema()
    assert set(schema["required"]) == {
        "user_id",
        "name",
        "hashed_token",
        "masked",
        "scopes",
        "version",
    }
    assert schema["additionalProperties"] is False
    data = {
        "user_id": "owner",
        "name": "Fixture",
        "hashed_token": "example-digest",
        "masked": "sk_…abcd",
        "scopes": ["build"],
        "version": 1,
        "expires_at": None,
    }
    assert "example-digest" not in repr(resource.schema.model_validate(data))
    for extra in (
        {"id": None},
        {"created_at": None},
        {"extra": "unknown"},
        {"version": True},
    ):
        with pytest.raises(ValidationError):
            resource.schema.model_validate({**data, **extra})


def test_api_key_utility_bytes_match_original_typescript():
    node = which("node")
    source = (
        Path(__file__).resolve().parents[2]
        / "packages/api/resources/api-key/src/utilities.ts"
    )
    if not node or not source.is_file():
        pytest.skip(
            "Node and the original Molecule API key utility source are required"
        )
    fixtures = ["fixture-public", "sk_stage_a🌐😃💡", "pretend_\ud800"]
    oracle = """
import { readFileSync } from 'node:fs';
const {hashPlaintextToken, maskPlaintextToken, constantTimeEqual} = await import(process.argv[1]);
const fixtures = JSON.parse(readFileSync(0, 'utf8'));
console.log(JSON.stringify(fixtures.map(value => [
  hashPlaintextToken(value), maskPlaintextToken(value), constantTimeEqual(value, value + '\\0')
])));
"""
    run = subprocess.run(
        [node, "--input-type=module", "-e", oracle, source.as_uri()],
        input=json.dumps(fixtures),
        text=True,
        capture_output=True,
        check=True,
        timeout=15,
        env={},
    )
    assert [
        [
            hash_plaintext_token(value),
            mask_plaintext_token(value),
            constant_time_equal(value, value + "\0"),
        ]
        for value in fixtures
    ] == json.loads(run.stdout)


async def test_corrupted_api_key_expiry_cannot_grant_access():
    fixture = "sk_nonsecret_test_fixture"

    class OldStore:
        async def find_one(self, table, **where):
            return {
                "hashed_token": hash_plaintext_token(fixture),
                "expires_at": "bad timestamp",
            }

    assert await ApiKeys(OldStore()).verify(fixture) is None


async def test_key_lifecycle_and_concurrent_rotation(resource_database):
    bonds = BondRegistry()
    bonds.bond("database", resource_database)
    app = create_app(bonds, [API_KEY])
    keys = bonds.require("api-key", as_type=ApiKeys)
    now = datetime.now(UTC).replace(microsecond=0)
    user_id = str(uuid4())
    expires = now + timedelta(hours=5)

    async with app.router.lifespan_context(app):
        created = await keys.create(
            user_id,
            "CI",
            scopes=["ci:deploy"],
            expires_at=expires,
            prefix="sk_staging_",
        )
        key_id = created.api_key["id"]
        row = await app.state.store.find_one("api_keys", id=key_id)
        if created.plaintext in repr(row) or created.plaintext in repr(created):
            pytest.fail("The API key is present in storage or printable diagnostics")
        if not constant_time_equal(
            row["hashed_token"], hash_plaintext_token(created.plaintext)
        ):
            pytest.fail("The stored digest does not match the key")
        assert row["masked"].startswith("sk_staging_…")
        verified = await keys.verify(created.plaintext)
        assert verified is not None and verified["scopes"] == ["ci:deploy"]
        await keys.record_use(key_id)
        used = await keys.verify(created.plaintext)
        assert used is not None and used["last_used_at"] >= now

        concurrent = await asyncio.gather(
            keys.rotate(key_id), keys.rotate(key_id), return_exceptions=True
        )
        replacements = [item for item in concurrent if not isinstance(item, Exception)]
        assert len(replacements) == 1
        assert sum(isinstance(item, LookupError) for item in concurrent) == 1
        old = await keys.verify(created.plaintext)
        assert old is None
        replacement = replacements[0]
        verified = await keys.verify(replacement.plaintext)
        assert verified["user_id"] == user_id
        assert verified["name"] == "CI" and verified["scopes"] == ["ci:deploy"]
        assert verified["expires_at"] == expires and verified["version"] == 1
        assert verified["masked"].startswith("sk_…")
        await keys.revoke(verified["id"])
        revoked = await keys.verify(replacement.plaintext)
        assert revoked is None
        expired = await keys.create(
            user_id, "Expired", expires_at=now - timedelta(hours=1)
        )
        exhausted = await keys.verify(expired.plaintext)
        assert exhausted is None
