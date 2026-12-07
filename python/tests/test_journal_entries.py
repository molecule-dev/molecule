"""Private journal routes, encrypted body reads, and mood consistency."""

import asyncio
import csv
import io
import secrets
from datetime import UTC, datetime, timedelta
from uuid import uuid4

from fastapi.testclient import TestClient

from molecule_api.bond import BondRegistry
from molecule_api.bonds.aes_encryption import AesEncryption
from molecule_api.bonds.credentials import BcryptPassword, JwtSessionTokens
from molecule_api.resources.journal_entries import (
    EntryCreate,
    JournalEntries,
    level_by_score,
    normalize_score,
)
from molecule_api.server import JOURNAL_ENTRY, USER, create_app


def _bonds(database):
    key = secrets.token_hex(32)
    bonds = BondRegistry()
    bonds.bond("database", database)
    bonds.bond("jwt", JwtSessionTokens(key, key, "HS256"))
    bonds.bond("password", BcryptPassword(4))
    bonds.bond("encryption", AesEncryption(secrets.token_hex(32)))
    return bonds


def test_journal_routes_encryption_fallback_and_export(resource_database):
    bonds = _bonds(resource_database)
    app = create_app(bonds, [JOURNAL_ENTRY, USER])
    journal = bonds.require("journal-entry", as_type=JournalEntries)
    with TestClient(app) as client:

        def account(name):
            row = client.post(
                "/api/users", json={"username": name, "password": "valid-password"}
            )
            assert row.status_code == 201
            return row.json()["props"]["id"], {
                "Authorization": row.headers["authorization"]
            }

        owner_id, owner = account("journal-owner")
        _, other = account("journal-other")
        client.cookies.clear()
        base = "/api/journal"
        assert client.get(base + "/entries").status_code == 401
        assert client.get(base + "/entries", headers=other).json() == []
        prompt_id = str(uuid4())
        now = datetime.now(UTC)
        body = 'Wrote, "a quote".\nAnother line.'
        created = client.post(
            base + "/entries",
            headers=owner,
            json={
                "title": "Résumé",
                "body": body,
                "mood": "good",
                "tags": ["writing", "evening"],
                "prompt_id": prompt_id,
                "written_at": now.isoformat(),
            },
        )
        assert created.status_code == 201
        row = created.json()
        identifier = row["id"]
        detail = f"{base}/entries/{identifier}"
        assert row["mood"] == "good" and row["word_count"] == 5
        assert row["preview"] == 'Wrote, "a quote". Another line.'
        assert row["prompt"] == prompt_id
        assert row["date"].endswith("Z")
        assert client.get(detail, headers=other).status_code == 404
        assert (
            client.put(detail, headers=other, json={"body": "No access"}).status_code
            == 404
        )
        assert client.delete(detail, headers=other).status_code == 404
        assert client.get(base + "/export/json", headers=other).json()["records"] == []

        async def verify_encryption():
            persisted = await journal.store.find_one(
                "journal_entries", id=identifier, user_id=owner_id
            )
            assert persisted and persisted["body_encrypted"] != body
            assert (
                await journal.encryption.decrypt(persisted["body_encrypted"], owner_id)
                == body
            )
            await journal.store.update(
                "journal_entries",
                {"body_encrypted": "invalid-ciphertext"},
                id=identifier,
            )

        client.portal.call(verify_encryption)
        assert client.get(detail, headers=owner).json()["body"] == body
        assert client.get(base + "/streak", headers=owner).json() == {"streak": 1}
        csv_file = client.get(base + "/export/CSV", headers=owner)
        assert csv_file.headers["content-disposition"].endswith('.csv"')
        assert csv_file.headers["cache-control"] == "no-store"
        [exported] = list(csv.DictReader(io.StringIO(csv_file.text)))
        assert exported["title"] == "Résumé" and exported["body"] == body
        assert exported["tags"] == "writing|evening"
        assert "## Résumé" in client.get(base + "/export/txt", headers=owner).text
        assert client.get(base + "/export/invalid", headers=owner).status_code == 400
        changed = client.put(
            detail,
            headers=owner,
            json={
                "mood": "radiant",
                "body": "Corrected",
                "tags": [],
            },
        ).json()
        assert (changed["body"], changed["mood"], changed["word_count"]) == (
            "Corrected",
            "radiant",
            1,
        )
        [record] = client.get(base + "/export/json", headers=owner).json()["records"]
        assert record["body"] == "Corrected" and record["tags"] == []
        assert client.delete(detail, headers=owner).status_code == 204
        assert client.get(detail, headers=owner).status_code == 404


async def test_concurrent_daily_mood_and_distinct_utc_streaks(resource_database):
    assert [level_by_score(value) for value in (None, 0, 1.5, 4.5, 25)] == [
        "neutral",
        "struggling",
        "low",
        "radiant",
        "radiant",
    ]
    assert [normalize_score(value) for value in (None, 0, 2, 3, 5, 10)] == [
        0.5,
        0.0,
        0.25,
        0.5,
        1.0,
        1.0,
    ]
    bonds = _bonds(resource_database)
    app = create_app(bonds, [JOURNAL_ENTRY])
    journal = bonds.require("journal-entry", as_type=JournalEntries)
    owner = str(uuid4())
    anchor = datetime(2026, 12, 20, 13, tzinfo=UTC)
    async with app.router.lifespan_context(app):
        await asyncio.gather(
            *(
                journal.create(
                    owner,
                    EntryCreate(
                        body=f"Day {days}",
                        mood="neutral",
                        written_at=(anchor - timedelta(days=days)).isoformat(),
                    ),
                )
                for days in (1, 1, 2, 3, 5)
            )
        )
        assert await journal.store.count("mood_entries", user_id=owner) == 1
        assert await journal.streak(owner, at=anchor) == 3
        assert await journal.streak(owner, at=anchor + timedelta(days=1)) == 0
        assert len(await journal.list_entries(owner, 3)) == 3
