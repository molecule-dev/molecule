"""Exercise API-key storage and rotation through the registered ASGI resource."""

import asyncio
from datetime import UTC, datetime, timedelta
from uuid import uuid4

import pytest

from molecule_api.bond import BondRegistry
from molecule_api.resources.api_keys import (
    ApiKeys,
    constant_time_equal,
    hash_plaintext_token,
)
from molecule_api.server import API_KEY, create_app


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
