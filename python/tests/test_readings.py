"""Owner-scoped sensor readings, database buckets, and atomic batches."""

import asyncio
import json
import secrets
import shutil
from pathlib import Path
from uuid import uuid4

import pytest
from fastapi.testclient import TestClient
from molecule_api.bond import BondRegistry
from molecule_api.bonds.credentials import BcryptPassword, JwtSessionTokens
from molecule_api.resources.readings import ReadingInput, ReadingQuery, Readings
from molecule_api.server import USER, create_app

_READINGS = "@molecule/api-resource-readings"


def _bonds(database):
    key = secrets.token_hex(32)
    bonds = BondRegistry()
    bonds.bond("database", database)
    bonds.bond("jwt", JwtSessionTokens(key, key, "HS256"))
    bonds.bond("password", BcryptPassword(4))
    return bonds


async def test_readings_batch_rolls_back_already_inserted_groups(resource_database):
    bonds = _bonds(resource_database)
    app = create_app(bonds, [_READINGS])
    service = bonds.require("readings", as_type=Readings)
    owner = str(uuid4())
    normal = ReadingInput(
        sensor_id="sensor",
        metric="fixture",
        value=1.25,
        recorded_at="2027-03-04T11:01:00+02:00",
    )
    invalid = normal.model_copy(update={"recorded_at": "invalid"})
    async with app.router.lifespan_context(app):
        with pytest.raises(ValueError):
            await service.ingest_bulk(owner, [normal] * 105 + [invalid])
        assert await service.count_readings(owner) == 0
        assert await service.ingest_bulk(owner, [normal] * 105) == 105
        assert await service.count_readings(owner) == 105
        raw = await service.list_raw_readings(owner, ReadingQuery(limit=1))
        aggregates = await service.list_aggregated_readings(
            owner, ReadingQuery(granularity="hour")
        )
        assert raw == [
            {
                "recorded_at": "2027-03-04T09:01:00.000Z",
                "value": 1.25,
                "metric": "fixture",
                "sensor_id": "sensor",
                "unit": None,
            }
        ]
        assert aggregates == [
            {
                "bucket_at": "2027-03-04T09:00:00.000Z",
                "metric": "fixture",
                "sensor_id": "sensor",
                "min": 1.25,
                "max": 1.25,
                "avg": 1.25,
                "sum": 131.25,
                "count": 105,
            }
        ]
    reference = (
        Path(__file__).resolve().parents[2]
        / "packages/api/resources/readings/src/service.ts"
    )
    node = shutil.which("node")
    if node is not None and reference.is_file():
        script = """
          import { registerHooks } from 'node:module';
          const database = `
            export const count = async () => 105;
            export const create = () => { throw new Error('unexpected write'); };
            export const findMany = async () => [{
              recorded_at: new Date('2027-03-04T11:01:00+02:00'),
              value: '1.25', metric: 'fixture', sensor_id: 'sensor', unit: null,
            }];
            export const query = async () => ({rows: [{
              bucket_at: new Date('2027-03-04T09:00:00Z'),
              metric: 'fixture', sensor_id: 'sensor', min: '1.25', max: '1.25',
              avg: '1.25', sum: '131.25', count: '105',
            }]});
          `;
          registerHooks({
            resolve(name, context, next) {
              if (name === '@molecule/api-database') {
                return {url: 'data:text/javascript,' + encodeURIComponent(database),
                        shortCircuit: true};
              }
              return next(name, context);
            }
          });
          const service = await import(process.argv[1]);
          process.stdout.write(JSON.stringify({
            raw: await service.listRawReadings('owner', {limit: 1}),
            aggregates: await service.listAggregatedReadings('owner', {granularity: 'hour'}),
            count: await service.countReadings('owner'),
          }));
        """
        process = await asyncio.create_subprocess_exec(
            node,
            "--input-type=module",
            "-e",
            script,
            reference.as_uri(),
            env={},
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
        )
        output, _ = await asyncio.wait_for(process.communicate(), 10)
        assert process.returncode == 0
        assert {"raw": raw, "aggregates": aggregates, "count": 105} == json.loads(
            output
        )


def test_readings_queries_filter_and_group_in_utc(resource_database):
    app = create_app(_bonds(resource_database), [USER, _READINGS])
    with TestClient(app) as client:
        accounts = []
        for username in ("sensor-owner", "sensor-observer"):
            response = client.post(
                "/api/users", json={"username": username, "password": "valid-password"}
            )
            assert response.status_code == 201
            accounts.append(
                {"Authorization": "Bearer " + response.json()["accessToken"]}
            )
        client.cookies.clear()
        owner, observer = accounts
        path = "/api/readings"
        template = {"sensor_id": "sensor", "metric": "temperature", "unit": "C"}
        assert client.get(path).status_code == 401
        invalid_number = client.post(
            path, headers=owner, json={**template, "value": "1"}
        )
        assert invalid_number.status_code == 400
        assert invalid_number.json()["errors"] == [
            {
                "field": "value",
                "message": "Invalid input: expected number, received string",
                "code": "invalid_type",
            }
        ]
        event = {
            **template,
            "value": 1.25,
            "recorded_at": "2027-03-04T11:01:00+02:00",
            "metadata": {"fixture": True},
        }
        response = client.post(path, headers=owner, json=event)
        assert response.status_code == 201
        assert response.json()["metadata"] == {"fixture": True}
        rest = [
            {**template, "recorded_at": "2027-03-04T09:03:00Z", "value": 2.75},
            {**template, "recorded_at": "2027-03-04T09:05:00Z", "value": -3},
            {**template, "recorded_at": "2027-03-04T10:00:00Z", "value": 6},
            {
                **template,
                "recorded_at": "2027-03-04T09:01:00Z",
                "sensor_id": "other",
                "value": 50,
            },
            {**template, "recorded_at": "1969-12-31T23:58:00Z", "value": 7},
        ]
        assert client.post(
            path + "/bulk", headers=owner, json={"readings": rest}
        ).json() == {"inserted": 5}
        assert (
            client.post(
                path, headers=observer, json={**event, "value": 100}
            ).status_code
            == 201
        )
        common = {
            "sensor_id": "sensor",
            "metric": "temperature",
            "from": "2027-03-04T09:01:00Z",
            "to": "2027-03-04T10:00:00Z",
        }
        raw = client.get(path, headers=owner, params={**common, "limit": 2}).json()
        assert [row["recorded_at"] for row in raw] == [
            "2027-03-04T09:01:00.000Z",
            "2027-03-04T09:03:00.000Z",
        ]
        assert [row["value"] for row in raw] == [1.25, 2.75]
        assert (
            client.get(path, headers=owner, params={**common, "limit": "0x2"}).json()
            == raw
        )
        repeated = client.get(
            path, headers=owner, params=[("limit", "1"), ("limit", "2")]
        )
        assert repeated.status_code == 400
        assert repeated.json() == {
            "error": "Validation failed",
            "errors": [
                {
                    "field": "limit",
                    "message": "Invalid input: expected number, received NaN",
                    "code": "invalid_type",
                }
            ],
        }
        assert (
            client.get(path, headers=owner, params={"from": "", "to": ""}).json()
            == client.get(path, headers=owner).json()
        )
        for invalid in (
            {"sensor_id": "😀" * 61},
            {"metric": "😀" * 41},
            {"unit": "😀" * 21},
            {"metadata": None},
            {"recorded_at": None},
        ):
            rejected = client.post(path, headers=owner, json={**event, **invalid})
            assert rejected.status_code == 400
            validation = rejected.json()
            assert validation["error"] == "Validation failed"
            assert validation["errors"][0]["field"] == next(iter(invalid))
        bins = client.get(
            path, headers=owner, params={**common, "granularity": "5min"}
        ).json()
        assert [bucket["bucket_at"] for bucket in bins] == [
            "2027-03-04T09:00:00.000Z",
            "2027-03-04T09:05:00.000Z",
            "2027-03-04T10:00:00.000Z",
        ]
        assert bins[0] == {
            "bucket_at": "2027-03-04T09:00:00.000Z",
            "metric": "temperature",
            "sensor_id": "sensor",
            "min": 1.25,
            "max": 2.75,
            "avg": 2,
            "sum": 4,
            "count": 2,
        }
        daily = client.get(
            path, headers=owner, params={**common, "granularity": "day"}
        ).json()
        assert daily[0]["sum"] == 7 and daily[0]["count"] == 4
        hourly = client.get(
            path, headers=observer, params={**common, "granularity": "hour"}
        ).json()
        assert len(hourly) == 1 and hourly[0]["sum"] == 100
        earliest = client.get(
            path, headers=owner, params={"granularity": "5min", "limit": 1}
        ).json()
        assert earliest[0]["bucket_at"] == "1969-12-31T23:55:00.000Z"
        invalid_granularity = client.get(
            path, headers=owner, params={"granularity": "week"}
        )
        assert invalid_granularity.status_code == 400
        assert invalid_granularity.json()["errors"] == [
            {
                "field": "granularity",
                "message": 'Invalid option: expected one of "raw"|"5min"|"hour"|"day"',
                "code": "invalid_value",
            }
        ]
        assert (
            client.get(path, headers=owner, params={"from": "wrong"}).status_code == 400
        )
