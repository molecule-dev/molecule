"""Private journal routes, encrypted body reads, and mood consistency."""

import asyncio
import csv
import io
import json
import secrets
import subprocess
from datetime import UTC, datetime, timedelta
from pathlib import Path
from shutil import which
from uuid import uuid4

import pytest
from fastapi.testclient import TestClient

from molecule_api.bond import BondRegistry
from molecule_api.bonds.aes_encryption import AesEncryption
from molecule_api.bonds.credentials import BcryptPassword, JwtSessionTokens
from molecule_api.resources.journal_entries import (
    EntryCreate,
    JournalEntries,
    _preview,
    format_export,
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


def test_journal_export_preview_and_mood_match_typescript():
    node = which("node")
    source = (
        Path(__file__).resolve().parents[2] / "packages/api/resources/journal-entry/src"
    )
    if not node or not source.is_dir():
        pytest.skip("Node and the original journal utilities are required")
    at = datetime(2026, 12, 8, 3, 40, tzinfo=UTC)
    records = [
        {
            "id": "fixture",
            "date": "2026-12-08T03:00:00.000Z",
            "title": 'Résumé, "notes"',
            "mood": "good",
            "tags": ["writing", "evening"],
            "word_count": 3,
            "body": "One, two\nThree.",
        },
        {
            "id": "second",
            "date": "2026-12-07T08:00:00.000Z",
            "title": "",
            "mood": "neutral",
            "tags": [],
            "word_count": 1,
            "body": "Hi 🌤️",
        },
    ]
    previews = [
        " Alpha\u0085Beta\u2003 Gamma\tDelta\ufeff",
        "p" + "🙂" * 101,
        "🙂" * 101,
        " \n\t  ",
    ]
    scores = [None, -1, 1.5, 2.49, 2.5, 3.5, 4.5, 7]
    formats = ("json", "csv", "txt")
    proc = subprocess.run(
        [
            node,
            "--input-type=module",
            "-e",
            """
        import { readFileSync } from 'node:fs';
        import { registerHooks } from 'node:module';
        const base = process.argv[1];
        registerHooks({ resolve(specifier, context, next) {
          if (specifier === './types.js' && context.parentURL?.startsWith(base)) {
            return next('./types.ts', context);
          }
          if (specifier === '@molecule/api-database') return next(
            'data:text/javascript,export const create=0,deleteById=0,findById=0,findMany=0,updateById=0;', context);
          return next(specifier, context);
        } });
        const fixtures = JSON.parse(readFileSync(0, 'utf8'));
        const RealDate = globalThis.Date;
        globalThis.Date = class extends RealDate {
          constructor(...args) { super(...(args.length ? args : [fixtures.date])); }
        };
        const types = await import(base + '/types.ts');
        const service = await import(base + '/service.ts');
        const preview = await Promise.all(fixtures.previews.map(async body =>
          (await service.shapeEntry({id:'fixture', written_at:fixtures.date}, body)).preview));
        const scores = fixtures.scores.map(value => [types.levelByScore(value), types.normalizeScore(value)]);
        const formats = fixtures.formats.map(format => {
          const {contentType, body} = service.formatExport(fixtures.records, format);
          return [contentType, body];
        });
        console.log(JSON.stringify({preview, scores, formats}));
        """,
            source.as_uri(),
        ],
        input=json.dumps(
            {
                "date": at.isoformat(),
                "records": records,
                "previews": previews,
                "scores": scores,
                "formats": formats,
            }
        ),
        text=True,
        capture_output=True,
        check=True,
        timeout=15,
        env={},
    )
    assert {
        "preview": [_preview(value) for value in previews],
        "scores": [[level_by_score(value), normalize_score(value)] for value in scores],
        "formats": [list(format_export(records, value, at=at)) for value in formats],
    } == json.loads(proc.stdout)


def test_journal_routes_encryption_fallback_and_export(resource_database, monkeypatch):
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
        anonymous = client.get(base + "/entries")
        assert anonymous.status_code == 401 and anonymous.json() == {
            "error": "Unauthorized"
        }
        assert client.get(base + "/entries", headers=other).json() == []
        malformed = client.get(base + "/entries/invalid", headers=owner)
        assert malformed.status_code == 400
        assert malformed.json() == {
            "error": "Validation failed",
            "errors": [
                {"field": "id", "message": "Invalid UUID", "code": "invalid_format"}
            ],
        }
        no_body = client.post(base + "/entries", headers=owner, json={})
        assert no_body.status_code == 400
        assert no_body.json() == {
            "error": "Validation failed",
            "errors": [
                {
                    "field": "body",
                    "message": "Invalid input: expected string, received undefined",
                    "code": "invalid_type",
                }
            ],
        }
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
        hidden = client.get(detail, headers=other)
        assert hidden.status_code == 404 and hidden.json() == {
            "error": "Journal entry not found"
        }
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
            assert await journal.decrypt_if_needed(persisted) == body
            assert (await journal.shape_entry(persisted, body))["preview"] == row[
                "preview"
            ]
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
        unsupported = client.get(base + "/export/invalid", headers=owner)
        assert unsupported.status_code == 400 and unsupported.json() == {
            "error": "Unsupported export format."
        }

        async def unavailable(*_args, **_kwargs):
            raise OSError("Private fixture diagnostic.")

        with monkeypatch.context() as patch:
            patch.setattr(JournalEntries, "export", unavailable)
            failure = client.get(base + "/export/json", headers=owner)
        assert failure.status_code == 500 and failure.json() == {
            "error": "Internal server error"
        }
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
        long_entry = client.post(
            base + "/entries", headers=owner, json={"body": "🙂" * 101}
        )
        assert long_entry.status_code == 201
        assert long_entry.json()["preview"] == "🙂" * 98 + "\ud83d…"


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
