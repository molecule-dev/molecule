"""Verify event catalogs, recurring windows, and public availability."""

import asyncio
import json
import os
import secrets
import shutil
import subprocess
from pathlib import Path
from tempfile import TemporaryDirectory

import pytest
from fastapi.testclient import TestClient
from molecule_api.bond import BondRegistry
from molecule_api.bonds.credentials import BcryptPassword, JwtSessionTokens
from molecule_api.resources.event_types import (
    AvailabilityRule,
    EventTypeCreate,
    EventTypePatch,
    EventTypes,
    _calendar_day,
    generate_slots,
)
from molecule_api.server import EVENT_TYPE, USER, create_app
from pydantic import ValidationError


def test_event_type_routes_and_atomic_replacement(resource_database):
    key = secrets.token_hex(32)
    bonds = BondRegistry()
    bonds.bond("database", resource_database)
    bonds.bond("jwt", JwtSessionTokens(key, key, "HS256"))
    bonds.bond("password", BcryptPassword(4))
    with TestClient(create_app(bonds, [USER, EVENT_TYPE])) as client:
        accounts = []
        for username in ("event-host", "event-other"):
            result = client.post(
                "/api/users", json={"username": username, "password": "valid-password"}
            )
            assert result.status_code == 201
            accounts.append(result)
        owner_id = accounts[0].json()["user"]["id"]
        owner, other = (
            {"Authorization": item.headers["authorization"]} for item in accounts
        )
        client.cookies.clear()

        base = "/api/event-types"
        assert client.get(base).status_code == 401
        invalid = client.post(
            base,
            headers=owner,
            json={
                "name": "😀" * 121,
                "slug": "-invalid",
                "duration_minutes": "30",
                "location_kind": "unknown",
            },
        )
        assert invalid.status_code == 400
        assert invalid.json() == {
            "error": "Validation failed",
            "errors": [
                {
                    "field": "name",
                    "message": "Too big: expected string to have <=120 characters",
                    "code": "too_big",
                },
                {
                    "field": "slug",
                    "message": "slug must be lowercase kebab-case",
                    "code": "invalid_format",
                },
                {
                    "field": "duration_minutes",
                    "message": "Invalid input: expected number, received string",
                    "code": "invalid_type",
                },
                {
                    "field": "location_kind",
                    "message": 'Invalid option: expected one of "video"|"phone"|"in_person"|"custom"',
                    "code": "invalid_value",
                },
            ],
        }
        missing = client.post(base, headers=owner, json={})
        assert missing.status_code == 400
        assert missing.json() == {
            "error": "Validation failed",
            "errors": [
                {
                    "field": name,
                    "message": "Invalid input: expected string, received undefined",
                    "code": "invalid_type",
                }
                for name in ("name", "slug")
            ],
        }
        created = client.post(
            base,
            headers=owner,
            json={
                "name": "Meet",
                "slug": "contact-me",
                "location_kind": "custom",
                "location_value": {"type": "call"},
                "buffer_before_minutes": 5,
                "buffer_after_minutes": 10,
            },
        )
        assert created.status_code == 201
        entry = created.json()
        assert entry["is_active"] is True and entry["duration_minutes"] == 30
        assert entry["location_value"] == {"type": "call"}
        private_url = f"{base}/{entry['id']}"
        published_url = f"{base}/by-slug/contact-me"
        slots_url = f"{published_url}/availability"
        rules_url = f"{base}/availability/rules"
        assert client.get(published_url).json() == {"eventType": entry}
        assert client.get(private_url, headers=other).status_code == 404
        assert (
            client.put(
                private_url, headers=other, json={"is_active": False}
            ).status_code
            == 404
        )
        assert client.delete(private_url, headers=other).status_code == 404
        assert client.get(base, headers=other).json() == []
        assert client.get(rules_url).status_code == 401
        missing_date = client.get(slots_url)
        assert missing_date.status_code == 400
        assert missing_date.json() == {
            "error": "Validation failed",
            "errors": [
                {
                    "field": "date",
                    "message": "Invalid input: expected string, received undefined",
                    "code": "invalid_type",
                }
            ],
        }
        bad_format = client.get(slots_url, params={"date": "March 2026"})
        assert bad_format.status_code == 400
        assert bad_format.json()["errors"] == [
            {
                "field": "date",
                "message": "date must be YYYY-MM-DD",
                "code": "invalid_format",
            },
            {
                "field": "date",
                "message": "date must be a valid calendar date",
                "code": "custom",
            },
        ]
        duplicate = client.get(slots_url + "?date=2026-03-02&date=2026-03-03")
        assert duplicate.status_code == 400
        assert "received array" in duplicate.json()["errors"][0]["message"]
        assert client.get(f"{base}/malformed").status_code == 401
        assert client.get(f"{base}/malformed", headers=owner).status_code == 404
        assert (
            client.get(slots_url, params={"date": "2026-03-02"}).json()["slots"] == []
        )

        rule = {
            "day_of_week": 1,
            "start_minute": 540,
            "end_minute": 660,
            "timezone": "UTC",
        }
        replacement = client.put(
            rules_url, headers=owner, json=[{**rule, "day_of_week": 3}, rule]
        )
        assert replacement.status_code == 200
        assert [row["day_of_week"] for row in replacement.json()] == [1, 3]
        assert client.get(rules_url, headers=other).json() == []
        assert (
            client.put(
                rules_url, headers=owner, json=[{**rule, "end_minute": 539}]
            ).status_code
            == 400
        )
        assert client.get(rules_url, headers=owner).json() == replacement.json()
        monday = client.get(slots_url, params={"date": "2026-03-02"})
        assert monday.json() == {
            "duration_minutes": 30,
            "slots": [
                {
                    "start": "2026-03-02T09:00:00.000Z",
                    "end": "2026-03-02T09:30:00.000Z",
                    "available": True,
                },
                {
                    "start": "2026-03-02T09:45:00.000Z",
                    "end": "2026-03-02T10:15:00.000Z",
                    "available": True,
                },
            ],
        }
        assert (
            client.get(slots_url, params={"date": "2026-03-03"}).json()["slots"] == []
        )
        for impossible_date in ("2026-02-30", "2026-19-10"):
            invalid_calendar = client.get(slots_url, params={"date": impossible_date})
            assert invalid_calendar.status_code == 400
            assert invalid_calendar.json()["errors"] == [
                {
                    "field": "date",
                    "message": "date must be a valid calendar date",
                    "code": "custom",
                }
            ]

        async def replace_concurrently():
            events = bonds.require("event-type", as_type=EventTypes)
            await asyncio.gather(
                events.replace_rules(owner_id, [AvailabilityRule(**rule)]),
                events.replace_rules(
                    owner_id, [AvailabilityRule(**{**rule, "day_of_week": 4})]
                ),
            )
            return await events.list_rules(owner_id)

        assert client.portal is not None
        resulting = client.portal.call(replace_concurrently)
        assert len(resulting) == 1 and resulting[0]["day_of_week"] in (1, 4)
        retired = client.put(
            private_url,
            headers=owner,
            json={"is_active": False, "location_value": "contact phone"},
        )
        assert retired.status_code == 200
        assert retired.json()["location_value"] == "contact phone"
        assert retired.json()["updated_at"] == entry["updated_at"]
        assert client.get(private_url, headers=owner).json()["is_active"] is False
        assert client.get(base, headers=owner).json()[0]["id"] == entry["id"]
        assert client.get(published_url).status_code == 404
        assert client.get(slots_url, params={"date": "2026-03-02"}).status_code == 404
        assert client.delete(private_url, headers=owner).status_code == 204


async def test_event_type_validation_and_slot_generation_match_typescript():
    oracle = os.getenv("MOLECULE_TEST_ZOD_JS_DIR")
    node = shutil.which("node")
    if not oracle or not node:
        pytest.skip("Node and a MOLECULE_TEST_ZOD_JS_DIR with Zod 4.6.7 are required")
    source = (
        Path(__file__).resolve().parents[2] / "packages/api/resources/event-type/src"
    )
    samples = [
        ("create", {"name": "😀" * 120, "slug": "meet-23", "position": 2**53 - 1}),
        ("create", {"name": "😀" * 121, "slug": "meet-23"}),
        ("create", {"name": "Meet", "slug": "-meet"}),
        ("create", {"name": "Meet", "slug": "meet", "duration_minutes": "30"}),
        ("create", {"name": "Meet", "slug": "meet", "location_value": {"x": [True]}}),
        ("update", {"position": 2**53}),
        ("update", {"position": 2.0, "description": "😀" * 2000, "color": None}),
        ("update", {"description": "😀" * 2001}),
        ("update", {"color": "😀" * 41}),
        ("update", {"buffer_before_minutes": 7.5}),
        ("update", {"location_value": None, "name": None}),
        ("update", {"location_value": None, "description": None}),
    ]
    slots = [
        {
            "date": "2026-03-02",
            "durationMinutes": 30,
            "bufferBeforeMinutes": 5,
            "bufferAfterMinutes": 10,
            "rules": [
                {"day_of_week": 1, "start_minute": 540, "end_minute": 660},
                {"day_of_week": 1, "start_minute": 720, "end_minute": 780},
                {"day_of_week": 3, "start_minute": 0, "end_minute": 1440},
            ],
        },
        {
            "date": "2026-11-01",
            "durationMinutes": 45,
            "rules": [{"day_of_week": 0, "start_minute": 15, "end_minute": 150}],
        },
    ]
    slots.extend({**slots[0], "date": value} for value in ("2026-02-30", "2026-19-10"))
    with TemporaryDirectory(dir=oracle) as temporary:
        target = Path(temporary)
        for name in ("service", "validation"):
            shutil.copyfile(source / f"{name}.ts", target / f"{name}.ts")
        reference = await asyncio.to_thread(
            subprocess.run,
            [
                node,
                "--input-type=module",
                "-e",
                """
                import { readFileSync } from 'node:fs';
                import { registerHooks } from 'node:module';
                import { pathToFileURL } from 'node:url';
                const root = pathToFileURL(process.cwd() + '/');
                registerHooks({ resolve(specifier, context, next) {
                  if (specifier === '@molecule/api-database') {
                    return next('data:text/javascript,' + encodeURIComponent(
                      'export const create=0,deleteById=0,findById=0,findMany=0,findOne=0,getPool=0,hasPool=0,updateById=0,withTransaction=0;'),
                      context);
                  }
                  return next(specifier, context);
                }});
                const validation = await import(new URL('validation.ts', root));
                const { generateSlots } = await import(new URL('service.ts', root));
                const fixtures = JSON.parse(readFileSync(0, 'utf8'));
                const inputs = fixtures.samples.map(([mode, values]) => {
                  const schema = mode === 'create' ? validation.eventTypeCreateSchema : validation.eventTypeUpdateSchema;
                  const parsed = schema.safeParse(values);
                  return parsed.success ? parsed.data : null;
                });
                console.log(JSON.stringify({ inputs, slots: fixtures.slots.map(generateSlots) }));
                """,
            ],
            cwd=target,
            input=json.dumps({"samples": samples, "slots": slots}),
            check=True,
            capture_output=True,
            env={},
            timeout=20,
            text=True,
        )
    expected = json.loads(reference.stdout)
    validated = []
    for mode, values in samples:
        schema = EventTypeCreate if mode == "create" else EventTypePatch
        try:
            validated.append(
                schema.model_validate(values).model_dump(exclude_unset=True)
            )
        except ValidationError:
            validated.append(None)
    assert validated == expected["inputs"]
    assert [
        generate_slots(
            day,
            case["durationMinutes"],
            case["rules"],
            buffer_before_minutes=case.get("bufferBeforeMinutes", 0),
            buffer_after_minutes=case.get("bufferAfterMinutes", 0),
        )
        if (day := _calendar_day(case["date"])) is not None
        else []
        for case in slots
    ] == expected["slots"]


async def test_event_type_routes_match_original_sqlite_resource(
    compare_mounted_resource,
):
    event = {
        "name": "Fixture meeting",
        "slug": "fixture-meeting",
        "location_kind": "custom",
        "location_value": {"type": "call"},
        "buffer_before_minutes": 5,
        "buffer_after_minutes": 10,
    }
    published = "/by-slug/fixture-meeting"
    availability = published + "/availability"
    rules = "/availability/rules"
    monday = {
        "day_of_week": 1,
        "start_minute": 540,
        "end_minute": 660,
        "timezone": "UTC",
    }
    cases = [
        ["GET", "", "none", None],
        [
            "POST",
            "",
            "owner",
            {"name": "", "slug": "-invalid", "duration_minutes": "30"},
        ],
        ["POST", "", "owner", event],
        ["GET", "", "owner", None],
        ["GET", published, "none", None],
        ["GET", "/:id", "owner", None],
        ["GET", "/:id", "observer", None],
        ["PUT", "/:id", "observer", {"is_active": False}],
        ["DELETE", "/:id", "observer", None],
        ["GET", availability, "none", None],
        ["GET", availability + "?date=not-a-date", "none", None],
        ["PUT", rules, "owner", [monday, {**monday, "day_of_week": 3}]],
        ["GET", rules, "owner", None],
        ["GET", rules, "observer", None],
        ["GET", availability + "?date=2027-02-01", "none", None],
        ["GET", availability + "?date=2027-02-02", "none", None],
        ["PUT", "/:id", "owner", {"is_active": False}],
        ["GET", published, "none", None],
        ["GET", "", "owner", None],
        ["DELETE", "/:id", "owner", None],
        ["GET", "", "owner", None],
    ]
    await compare_mounted_resource(
        "event-type",
        "createEventTypeRouter",
        "event_types.sql",
        EVENT_TYPE,
        cases,
    )
