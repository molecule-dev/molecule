"""Private medication schedules, dose logs, and adherence aggregates."""

import os
import secrets
from pathlib import Path

import pytest
from fastapi.testclient import TestClient
from httpx import ASGITransport, AsyncClient
from molecule_api.bond import BondRegistry
from molecule_api.bonds.credentials import BcryptPassword, JwtSessionTokens
from molecule_api.server import MEDICATION, USER, create_app


def test_medication_owner_scoping_and_complete_dose_lifecycle(resource_database):
    key = secrets.token_hex(32)
    bonds = BondRegistry()
    bonds.bond("database", resource_database)
    bonds.bond("jwt", JwtSessionTokens(key, key, "HS256"))
    bonds.bond("password", BcryptPassword(4))
    app = create_app(bonds, [USER, MEDICATION])
    with TestClient(app) as client:
        accounts = []
        for username in ("medication-owner", "medication-observer"):
            response = client.post(
                "/api/users", json={"username": username, "password": "valid-password"}
            )
            assert response.status_code == 201
            accounts.append(
                {"Authorization": "Bearer " + response.json()["accessToken"]}
            )
        client.cookies.clear()
        owner, observer = accounts
        path = "/api/medications"
        payload = {
            "name": "Fixture record",
            "dosage": "Assigned amount",
            "unit": "fixture",
            "times_of_day": ["09:00", "18:00"],
            "frequency": "custom",
            "start_date": "2027-02-01",
        }
        assert client.get(path).status_code == 401
        assert (
            client.post(
                path, headers=owner, json={**payload, "start_date": True}
            ).status_code
            == 400
        )
        response = client.post(path, headers=owner, json=payload)
        assert response.status_code == 201
        medication = response.json()
        assert medication["is_active"] is True and medication["times_of_day"] == [
            "09:00",
            "18:00",
        ]
        assert (
            medication["start_date"] == "2027-02-01" and medication["end_date"] is None
        )
        entry = path + "/" + medication["id"]
        assert client.get(entry, headers=observer).json() == {
            "error": "Medication not found"
        }
        assert client.get(path, headers=observer).json() == []
        assert (
            client.put(entry, headers=observer, json={"is_active": False}).status_code
            == 404
        )
        assert (
            client.post(entry + "/logs", headers=observer, json={}).status_code == 404
        )
        assert client.get(entry + "/logs", headers=observer).status_code == 404
        assert client.delete(entry, headers=observer).status_code == 404
        updated = client.put(
            entry,
            headers=owner,
            json={
                "is_active": False,
                "times_of_day": [],
                "end_date": "2027-03-01",
                "notes": "Closed",
            },
        ).json()
        assert updated["is_active"] is False and updated["end_date"] == "2027-03-01"
        assert client.get(path, headers=owner).json() == [updated]

        for index, status in enumerate(("taken", "skipped", "late", "missed"), 1):
            result = client.post(
                entry + "/logs",
                headers=owner,
                json={"taken_at": f"2027-02-0{index}T10:00:00+02:00", "status": status},
            )
            assert (
                result.status_code == 201
                and result.json()["taken_at"] == f"2027-02-0{index}T08:00:00.000Z"
            )
        for invalid_time in ("bad", None):
            assert (
                client.post(
                    entry + "/logs", headers=owner, json={"taken_at": invalid_time}
                ).status_code
                == 400
            )
        window = {"from": "2027-02-01T08:00:00Z", "to": "2027-02-04T08:00:00Z"}
        assert [
            item["status"]
            for item in client.get(entry + "/logs", headers=owner, params=window).json()
        ] == ["missed", "late", "skipped", "taken"]
        assert client.get(path + "/adherence", headers=owner, params=window).json() == {
            "taken": 1,
            "total": 4,
            "rate": 0.25,
        }
        assert client.get(
            path + "/adherence", headers=observer, params=window
        ).json() == {"taken": 0, "total": 0, "rate": 0}
        assert client.delete(entry, headers=owner).status_code == 204
        assert client.get(entry + "/logs", headers=owner).status_code == 404
        assert client.get(path + "/adherence", headers=owner, params=window).json() == {
            "taken": 0,
            "total": 0,
            "rate": 0,
        }


async def test_medication_routes_match_original_sqlite_resource(
    resource_database,
    run_original_provider,
):
    fixtures = os.getenv("MOLECULE_TEST_MEDICATION_JS_DIR")
    if not fixtures:
        pytest.skip("The original medication and SQLite package fixtures are required")
    schema = (
        Path(__file__).resolve().parents[1] / "src/molecule_api/schemas/medications.sql"
    )
    schedule = {
        "name": "Fixture schedule",
        "generic_name": None,
        "dosage": "Assigned amount",
        "unit": "fixture",
        "times_of_day": ["09:00", "18:00"],
        "start_date": "2027-02-01",
    }
    stamp = "2027-02-03T08:00:00.000Z"
    window = "?from=2027-02-01T08:00:00.000Z&to=2027-02-04T08:00:00.000Z"
    cases = [
        ["GET", "", "none", None],
        ["POST", "", "owner", schedule],
        ["GET", "/:id", "observer", None],
        ["GET", "", "observer", None],
        ["PUT", "/:id", "observer", {"is_active": False}],
        ["GET", "/:id/logs", "observer", None],
        ["POST", "/:id/logs", "observer", {}],
        ["DELETE", "/:id", "observer", None],
        ["PUT", "/:id", "owner", {"is_active": False, "notes": "Closed"}],
        ["GET", "", "owner", None],
        ["POST", "/:id/logs", "owner", {"taken_at": "2027-02-02T08:00:00.000Z"}],
        ["POST", "/:id/logs", "owner", {"taken_at": stamp, "status": "skipped"}],
        ["GET", "/:id/logs" + window, "owner", None],
        ["GET", "/adherence" + window, "owner", None],
        ["GET", "/adherence" + window, "observer", None],
        ["DELETE", "/:id", "owner", None],
        ["GET", "/:id/logs", "owner", None],
        ["GET", "/adherence" + window, "owner", None],
    ]
    reference = await run_original_provider(
        "resources/medication",
        """
        const sqlite = await import('@molecule/api-database-sqlite');
        const database = await import('@molecule/api-database');
        const {default: express} = await import('express');
        const pool = sqlite.createPool({path: ':memory:'});
        database.setPool(pool);
        database.setStore(sqlite.createStore(pool));
        const ddl = sqlite.translateDdlToSqlite(data.schema);
        for (const command of ddl.split(';').filter(value => value.trim())) {
          await pool.query(command);
        }
        const personas = {
          owner: '11111111-2222-4555-8222-111111111111',
          observer: '22222222-3333-4555-8222-222222222222',
        };
        const app = express();
        app.use(express.json());
        app.use((req, res, next) => {
          const userId = personas[req.get('x-fixture-persona')];
          if (userId) res.locals.session = {userId};
          next();
        });
        app.use('/api/medications', provider.createMedicationRouter());
        const server = app.listen(0, '127.0.0.1');
        await new Promise((resolve, reject) => {
          server.once('listening', resolve); server.once('error', reject);
        });
        let id;
        const result = [];
        try {
          for (const [method, path, persona, body] of data.cases) {
            const headers = {'x-fixture-persona': persona};
            if (body !== null) headers['content-type'] = 'application/json';
            const response = await fetch(
              'http://127.0.0.1:' + server.address().port + '/api/medications' + path.replace(':id', id),
              {method, headers, body: body !== null ? JSON.stringify(body) : undefined},
            );
            const document = response.status === 204 ? null : await response.json();
            if (method === 'POST' && path === '' && response.status === 201) id = document.id;
            result.push([response.status, document]);
          }
        } finally {
          await new Promise(resolve => server.close(resolve));
          await pool.end();
        }
        process.stdout.write(JSON.stringify(result));
        """,
        {"schema": schema.read_text(), "cases": cases},
        fixtures=(fixtures,),
    )

    key = secrets.token_hex(32)
    bonds = BondRegistry()
    bonds.bond("database", resource_database)
    bonds.bond("jwt", JwtSessionTokens(key, key, "HS256"))
    bonds.bond("password", BcryptPassword(4))
    app = create_app(bonds, [USER, MEDICATION])
    actual = []
    async with (
        app.router.lifespan_context(app),
        AsyncClient(
            transport=ASGITransport(app=app), base_url="http://fixture.test"
        ) as client,
    ):
        actors = {"none": {}}
        for persona in ("owner", "observer"):
            signup = await client.post(
                "/api/users",
                json={
                    "username": "medication-fixture-" + persona,
                    "password": "valid-password",
                },
            )
            assert signup.status_code == 201
            actors[persona] = {
                "Authorization": "Bearer " + signup.json()["accessToken"]
            }
        client.cookies.clear()
        identifier = ""
        for method, path, persona, body in cases:
            response = await client.request(
                method,
                "/api/medications" + path.replace(":id", identifier),
                headers=actors[persona],
                json=body,
            )
            document = None if response.status_code == 204 else response.json()
            if method == "POST" and not path and response.status_code == 201:
                identifier = document["id"]
            actual.append([response.status_code, document])

    def normalize(value):
        if isinstance(value, list):
            if len(value) == 2 and value[0] == 401:
                return [401]
            return [normalize(item) for item in value]
        if isinstance(value, dict):
            return {
                name: normalize(item)
                for name, item in value.items()
                if name
                not in {"id", "owner_id", "medication_id", "created_at", "updated_at"}
            }
        return value

    assert normalize(actual) == normalize(reference)
