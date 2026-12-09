"""Exercise API-key storage and rotation through the registered ASGI resource."""

import asyncio
import json
import re
import subprocess
from datetime import UTC, datetime, timedelta
from pathlib import Path
from shutil import which
from uuid import uuid4

import pytest
from pydantic import ValidationError

from molecule_api.bond import BondRegistry
from molecule_api.resources.api_keys import (
    DEFAULT_PREFIX,
    MASKED_TAIL_LENGTH,
    PLAINTEXT_BYTES,
    ApiKeys,
    constant_time_equal,
    generate_plaintext_token,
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
    source = Path(__file__).resolve().parents[2] / "packages/api/resources/api-key/src"
    if not node or not source.is_dir():
        pytest.skip(
            "Node and the original Molecule API key utility source are required"
        )
    fixtures = ["fixture-public", "sk_stage_a🌐😃💡", "pretend_\ud800"]
    oracle = """
import { readFileSync } from 'node:fs';
const base = process.argv[1];
const tokens = await import(base + '/utilities.ts');
const { resource } = await import(base + '/resource.ts');
const fixtures = JSON.parse(readFileSync(0, 'utf8'));
const generated = Array.from({ length: 4 }, () => tokens.generatePlaintextToken());
console.log(JSON.stringify({
  constants: [tokens.DEFAULT_PREFIX, tokens.PLAINTEXT_BYTES, tokens.MASKED_TAIL_LENGTH],
  cases: fixtures.map(value => [tokens.hashPlaintextToken(value), tokens.maskPlaintextToken(value),
    tokens.maskPlaintextToken(value, ''), tokens.constantTimeEqual(value, value + '\\0')]),
  format: generated.every(value => /^sk_[A-Za-z0-9_-]{43}$/.test(value)),
  distinct: new Set(generated).size === generated.length,
  schema: [resource.name, resource.tableName, resource.schema.additionalProperties,
    Object.keys(resource.schema.properties).sort(), [...resource.schema.required].sort()],
}));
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
    generated = [generate_plaintext_token() for _ in range(4)]
    schema = resource.schema.model_json_schema()
    assert {
        "constants": [DEFAULT_PREFIX, PLAINTEXT_BYTES, MASKED_TAIL_LENGTH],
        "cases": [
            [
                hash_plaintext_token(value),
                mask_plaintext_token(value),
                mask_plaintext_token(value, ""),
                constant_time_equal(value, value + "\0"),
            ]
            for value in fixtures
        ],
        "format": all(
            re.fullmatch(r"sk_[A-Za-z0-9_-]{43}", value) for value in generated
        ),
        "distinct": len(set(generated)) == len(generated),
        "schema": [
            resource.name,
            resource.table_name,
            schema["additionalProperties"],
            sorted(schema["properties"]),
            sorted(schema["required"]),
        ],
    } == json.loads(run.stdout)


@pytest.mark.parametrize(
    ("version", "expires_at"), [(1, "bad timestamp"), (2, None), (True, None)]
)
async def test_corrupted_api_key_expiry_or_version_cannot_grant_access(
    version, expires_at
):
    fixture = "sk_nonsecret_test_fixture"

    class OldStore:
        async def find_one(self, table, **where):
            return {
                "hashed_token": hash_plaintext_token(fixture),
                "expires_at": expires_at,
                "version": version,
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
