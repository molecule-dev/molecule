"""Private firmware release and fleet status contracts over the service databases."""

import asyncio
import os
from datetime import datetime
from secrets import token_hex
from uuid import uuid4

import pytest
from fastapi.testclient import TestClient
from httpx import ASGITransport, AsyncClient
from molecule_api.bond import BondRegistry
from molecule_api.bonds.credentials import BcryptPassword, JwtSessionTokens
from molecule_api.resources.firmware import DatabaseFirmwareDevices, Firmware
from molecule_api.server import FIRMWARE, USER, create_app

_IOT_SCHEMA = """
CREATE TABLE iot_devices (
    id UUID PRIMARY KEY, owner_id UUID NOT NULL, firmware_version TEXT, updated_at TIMESTAMPTZ
);
CREATE TABLE fleets (id UUID PRIMARY KEY, owner_id UUID NOT NULL);
CREATE TABLE fleet_memberships (id UUID PRIMARY KEY, fleet_id UUID NOT NULL, device_id UUID NOT NULL);
CREATE TABLE device_commands (
    id UUID PRIMARY KEY, device_id UUID NOT NULL, command_type TEXT NOT NULL,
    payload JSONB NOT NULL, priority TEXT NOT NULL, status TEXT NOT NULL,
    result JSONB, error_message TEXT, acknowledged_at TIMESTAMPTZ, completed_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL, updated_at TIMESTAMPTZ NOT NULL
);
"""


def test_firmware_versions_rollouts_and_device_scopes(resource_database):
    key = token_hex(32)
    bonds = BondRegistry()
    bonds.bond("database", resource_database)
    bonds.bond("jwt", JwtSessionTokens(key, key, "HS256"))
    bonds.bond("password", BcryptPassword(4))
    app = create_app(bonds, [USER, FIRMWARE])
    with TestClient(app) as client:

        def sign_up():
            response = client.post(
                "/api/users",
                json={
                    "username": "firmware-" + uuid4().hex[:14],
                    "password": "valid-password",
                },
            )
            assert response.status_code == 201
            client.cookies.clear()
            record = response.json()
            return record["user"]["id"], {
                "Authorization": "Bearer " + record["accessToken"]
            }

        owner, session = sign_up()
        other, unrelated = sign_up()
        first, second, foreign, fleet = (str(uuid4()) for _ in range(4))
        tokens = bonds.require("device-auth-token")

        async def seed():
            await resource_database.migrate([_IOT_SCHEMA])
            for device, account in ((first, owner), (second, owner), (foreign, other)):
                await app.state.store.create(
                    "iot_devices", {"id": device, "owner_id": account}
                )
            await app.state.store.create("fleets", {"id": fleet, "owner_id": owner})
            for device in (first, second, foreign):
                await app.state.store.create(
                    "fleet_memberships",
                    {"id": str(uuid4()), "fleet_id": fleet, "device_id": device},
                )
            return [
                await tokens.issue(device, scopes=scopes)
                for device, scopes in (
                    (first, ["firmware:device-status"]),
                    (second, ["firmware:device-status"]),
                    (foreign, ["firmware:device-status"]),
                    (first, ["device:read"]),
                )
            ]

        one, two, cross_owner, unscoped = client.portal.call(seed)
        root = "/api/firmware"
        assert client.get(root).status_code == 401
        assert (
            client.get(root, params={"limit": 999}, headers=session).status_code == 400
        )
        assert (
            client.post(
                root, json={"version": "", "device_type": "sensor"}, headers=session
            ).status_code
            == 400
        )
        created = client.post(
            root,
            json={
                "version": "2.1.0",
                "device_type": "sensor",
                "download_url": "https://files.example.test/firmware.bin",
                "checksum": "fixture-sha",
                "file_size": "48",
            },
            headers=session,
        )
        assert created.status_code == 201
        version = created.json()
        assert (
            version["status"] == "draft"
            and version["file_size"] == 48
            and version["released_at"] is None
        )
        version_path = f"{root}/{version['id']}"
        assert client.get(version_path, headers=unrelated).status_code == 404
        assert (
            client.put(
                version_path, headers=unrelated, json={"release_notes": "foreign edit"}
            ).status_code
            == 404
        )
        edited = client.put(
            version_path,
            headers=session,
            json={"release_notes": "local test", "owner_id": other},
        ).json()
        assert edited["owner_id"] == owner and edited["release_notes"] == "local test"
        rollouts = root + "/rollouts"
        payload = {
            "firmware_id": version["id"],
            "device_ids": [first, foreign],
            "fleet_id": fleet,
            "strategy": "canary",
        }
        assert (
            client.post(rollouts, json=payload, headers=session).json()["error"]
            == "Firmware must be published before rollout."
        )
        published = client.post(version_path + "/publish", headers=session).json()
        assert published["status"] == "published" and published["released_at"].endswith(
            "Z"
        )
        assert client.post(rollouts, json=payload, headers=unrelated).status_code == 404
        assert (
            client.post(
                rollouts,
                json={**payload, "device_ids": [foreign], "fleet_id": None},
                headers=session,
            ).status_code
            == 400
        )
        created_rollout = client.post(rollouts, json=payload, headers=session)
        assert created_rollout.status_code == 201
        rollout = created_rollout.json()
        assert rollout["strategy"] == "canary" and set(rollout["device_ids"]) == {
            first,
            second,
        }
        assert rollout["target_count"] == 2 and rollout["status"] == "active"
        assert client.get(rollouts + "/list", headers=unrelated).json() == []
        assigned = client.portal.call(app.state.store.find_many, "device_commands")
        assert {item["device_id"] for item in assigned} == {first, second}
        assert all(item["command_type"] == "firmware_update" for item in assigned)

        def report(device, auth_token, state):
            return client.post(
                f"{rollouts}/{rollout['id']}/devices/{device}/status",
                headers={"Authorization": "Bearer " + auth_token},
                json={"status": state},
            )

        assert report(first, unscoped.plaintext, "completed").status_code == 401
        assert report(first, two.plaintext, "completed").status_code == 403
        assert report(foreign, cross_owner.plaintext, "completed").status_code == 404
        assert report(first, one.plaintext, "invalid").status_code == 400
        assert report(first, one.plaintext, "completed").json() == {"ok": True}
        assert report(first, one.plaintext, "completed").json() == {"ok": True}
        progress = client.get(rollouts + "/list", headers=session).json()[0]
        assert (progress["completed_count"], progress["progress_percent"]) == (1, 50)
        assert report(second, two.plaintext, "failed").status_code == 200
        complete = client.get(
            rollouts + "/list", headers=session, params={"status": "failed"}
        ).json()[0]
        assert (
            complete["status"],
            complete["completed_count"],
            complete["failed_count"],
            complete["progress_percent"],
        ) == ("failed", 1, 1, 100)
        devices = client.portal.call(app.state.store.find_many, "iot_devices")
        assert {item["id"]: item["firmware_version"] for item in devices} == {
            first: "2.1.0",
            second: None,
            foreign: None,
        }


async def test_firmware_rollout_rolls_back_if_a_command_cannot_be_queued(
    resource_database,
    run_original_resource_database,
):
    key = token_hex(32)
    bonds = BondRegistry()
    bonds.bond("database", resource_database)
    bonds.bond("jwt", JwtSessionTokens(key, key, "HS256"))
    app = create_app(bonds, [FIRMWARE])
    owner, first, second = (str(uuid4()) for _ in range(3))

    class DisconnectedDevices(DatabaseFirmwareDevices):
        async def enqueue(self, device, payload, now):
            if device == second:
                raise RuntimeError("temporary fixture queue failure")
            return await super().enqueue(device, payload, now)

    async with app.router.lifespan_context(app):
        await resource_database.migrate([_IOT_SCHEMA])
        store = app.state.store
        for device in (first, second):
            await store.create("iot_devices", {"id": device, "owner_id": owner})
        firmware = Firmware(store, devices=DisconnectedDevices(store))
        version = await firmware.create_firmware_for_owner(
            owner, {"version": "1.0", "device_type": "sensor"}
        )
        await firmware.publish_firmware_for_owner(owner, version["id"])
        with pytest.raises(RuntimeError, match="temporary fixture queue failure"):
            await firmware.create_rollout_for_owner(
                owner, version["id"], device_ids=[first, second]
            )
        assert await store.count("firmware_rollouts") == 0
        assert await store.count("firmware_update_tasks") == 0
        assert await store.count("device_commands") == 0

    if os.getenv("MOLECULE_TEST_RESOURCE_JS_DIR"):
        failing_schema = _IOT_SCHEMA.replace(
            "command_type TEXT NOT NULL,",
            f"command_type TEXT NOT NULL CHECK (device_id != '{second}'),",
        )
        original = await run_original_resource_database(
            "firmware",
            """
            try {
              for (const statement of data.iotSchema.split(';')) {
                if (statement.trim()) await pool.query(data.postgresUrl?statement:backend.translateDdlToSqlite(statement));
              }
              for (const device of data.devices) {
                await pool.query('INSERT INTO iot_devices (id,owner_id) VALUES ($1,$2)',[device,data.owner]);
              }
              const version=await provider.createFirmwareForOwner(data.owner,{version:'1.0',device_type:'sensor'});
              await provider.publishFirmwareForOwner(data.owner,version.id);
              let rejected=false;
              try { await provider.createRolloutForOwner(data.owner,{firmware_id:version.id,device_ids:data.devices}); }
              catch { rejected=true; }
              const rows={};
              for (const table of ['firmware_rollouts','firmware_update_tasks','device_commands']) {
                rows[table]=Number((await pool.query(`SELECT COUNT(*) AS count FROM "${table}"`)).rows[0].count);
              }
              process.stdout.write(JSON.stringify({rejected,rows}));
            } finally { await pool.end(); }
            """,
            "firmware.sql",
            {"iotSchema": failing_schema, "devices": [first, second], "owner": owner},
        )
        assert original == {
            "rejected": True,
            "rows": {
                "firmware_rollouts": 0,
                "firmware_update_tasks": 0,
                "device_commands": 0,
            },
        }


async def test_mounted_firmware_routes_match_original_express(
    resource_database, run_original_resource_database
):
    devices = {name: str(uuid4()) for name in ("first", "second", "foreign")}
    fleet = str(uuid4())
    payload = {
        "version": "2.1.0",
        "device_type": "sensor",
        "file_size": "48",
        "download_url": "https://files.example.test/firmware.bin",
        "checksum": "fixture-sha",
    }
    request_rollout = {
        "firmware_id": ":firmware",
        "fleet_id": fleet,
        "device_ids": [devices["first"], devices["foreign"]],
        "strategy": "canary",
    }
    report = f"/rollouts/:rollout/devices/{devices['first']}/status"
    second_report = f"/rollouts/:rollout/devices/{devices['second']}/status"
    cases = [
        ("GET", "", "none", None, None),
        ("GET", "?limit=999", "owner", None, None),
        ("GET", "/missing", "owner", None, None),
        ("POST", "", "owner", {**payload, "version": ""}, None),
        ("POST", "", "owner", payload, "firmware"),
        ("GET", "/:firmware", "owner", None, None),
        ("GET", "/:firmware", "observer", None, None),
        ("PUT", "/:firmware", "observer", {"release_notes": "Foreign"}, None),
        (
            "PUT",
            "/:firmware",
            "owner",
            {"release_notes": "Fixture notes", "owner_id": ":observer"},
            None,
        ),
        ("POST", "/rollouts", "owner", request_rollout, None),
        ("POST", "/:firmware/publish", "owner", None, None),
        ("GET", "?device_type=sensor&status=published&limit=1", "owner", None, None),
        ("POST", "/rollouts", "owner", request_rollout, "rollout"),
        ("GET", "/rollouts/list?firmware_id=:firmware", "observer", None, None),
        ("POST", report, "none", {"status": "completed"}, None),
        ("POST", report, "second", {"status": "completed"}, None),
        ("POST", report, "first", {"status": "completed"}, None),
        ("POST", report, "first", {"status": "completed"}, None),
        (
            "POST",
            second_report,
            "second",
            {"status": "failed", "error_message": "fixture rejected"},
            None,
        ),
        ("GET", "/rollouts/list?status=failed", "owner", None, None),
    ]
    reference = await run_original_resource_database(
        "firmware",
        """
        const {default:express}=await import('express');
        const {randomUUID}=await import('node:crypto');
        const owner='11111111-2222-4555-8222-111111111111';
        const observer='22222222-3333-4555-8222-222222222222';
        for (const statement of data.iotSchema.split(';')) {
          if (statement.trim()) await pool.query(data.postgresUrl?statement:backend.translateDdlToSqlite(statement));
        }
        await pool.query('INSERT INTO fleets (id,owner_id) VALUES ($1,$2)',[data.fleet,owner]);
        for (const [persona,device] of Object.entries(data.devices)) {
          await pool.query('INSERT INTO iot_devices (id,owner_id) VALUES ($1,$2)',[device,persona==='foreign'?observer:owner]);
          await pool.query('INSERT INTO fleet_memberships (id,fleet_id,device_id) VALUES ($1,$2,$3)',[randomUUID(),data.fleet,device]);
        }
        const app=express();
        app.use(express.json());
        app.use((req,res,next) => {
          const userId={owner,observer}[req.get('x-fixture-persona')];
          if (userId) res.locals.session={userId};
          next();
        });
        app.use('/api/firmware',provider.createFirmwareRouter({requireDeviceToken:(req,res,next)=>{
          const persona=req.get('x-fixture-persona');
          const deviceId=data.devices[persona];
          if (!deviceId) return res.status(401).json({error:'Invalid device token.'});
          res.locals.deviceAuth={deviceId,ownerId:persona==='foreign'?observer:owner};
          next();
        }}));
        const listener=app.listen(0,'127.0.0.1');
        await new Promise(resolve=>listener.once('listening',resolve));
        const url='http://127.0.0.1:'+listener.address().port+'/api/firmware';
        const ids={owner,observer};
        const rows=[];
        try {
          for (const [method,path,persona,raw,capture] of data.cases) {
            const body=raw?Object.fromEntries(Object.entries(raw).map(([key,value])=>
              [key,typeof value==='string'&&value.startsWith(':')?ids[value.slice(1)]:value])):null;
            const pathWithIds=path.replace(/:(firmware|rollout)/g,(_,name)=>ids[name]);
            const copies=persona==='first'&&body?.status==='completed'?8:1;
            const outcomes=await Promise.all(Array.from({length:copies}, async()=>{
              const res=await fetch(url+pathWithIds,{method,headers:{'x-fixture-persona':persona,
                'content-type':'application/json'},...(body?{body:JSON.stringify(body)}:{})});
              return [res.status,await res.json(),res.headers.get('cache-control')];
            }));
            if (capture && outcomes[0][0]===201) ids[capture]=outcomes[0][1].id;
            rows.push(outcomes);
          }
        } finally {
          await new Promise(resolve=>listener.close(resolve));
          await pool.end();
        }
        process.stdout.write(JSON.stringify({rows,ids}));
        """,
        "firmware.sql",
        {"iotSchema": _IOT_SCHEMA, "cases": cases, "devices": devices, "fleet": fleet},
    )
    key = token_hex(32)
    bonds = BondRegistry()
    bonds.bond("database", resource_database)
    bonds.bond("jwt", JwtSessionTokens(key, key, "HS256"))
    bonds.bond("password", BcryptPassword(4))
    app = create_app(bonds, [USER, FIRMWARE])
    rows, ids = [], {}
    async with (
        app.router.lifespan_context(app),
        AsyncClient(
            transport=ASGITransport(app=app), base_url="http://fixture.test"
        ) as client,
    ):
        sessions = {"none": {}}
        for persona in ("owner", "observer"):
            signup = await client.post(
                "/api/users",
                json={"username": f"firmware-{persona}", "password": "valid-password"},
            )
            assert signup.status_code == 201
            ids[persona] = signup.json()["user"]["id"]
            sessions[persona] = {"authorization": signup.headers["authorization"]}
        client.cookies.clear()
        await resource_database.migrate([_IOT_SCHEMA])
        await app.state.store.create("fleets", {"id": fleet, "owner_id": ids["owner"]})
        tokens = bonds.require("device-auth-token")
        for persona, device in devices.items():
            owner = ids["observer" if persona == "foreign" else "owner"]
            await app.state.store.create(
                "iot_devices", {"id": device, "owner_id": owner}
            )
            await app.state.store.create(
                "fleet_memberships",
                {"id": str(uuid4()), "fleet_id": fleet, "device_id": device},
            )
            token = await tokens.issue(device, scopes=["firmware:device-status"])
            sessions[persona] = {"authorization": f"Bearer {token.plaintext}"}
        for method, path, persona, body, capture in cases:
            path = path.replace(":firmware", ids.get("firmware", "")).replace(
                ":rollout", ids.get("rollout", "")
            )
            if body:
                body = {
                    name: ids[value[1:]]
                    if isinstance(value, str) and value.startswith(":")
                    else value
                    for name, value in body.items()
                }
            copies = (
                8
                if persona == "first" and body and body.get("status") == "completed"
                else 1
            )
            responses = await asyncio.gather(
                *(
                    client.request(
                        method,
                        "/api/firmware" + path,
                        headers=sessions[persona],
                        json=body,
                    )
                    for _ in range(copies)
                )
            )
            if capture and responses[0].status_code == 201:
                ids[capture] = responses[0].json()["id"]
            rows.append(
                [
                    [
                        response.status_code,
                        response.json(),
                        response.headers.get("cache-control"),
                    ]
                    for response in responses
                ]
            )

    def comparable(value, replacements):
        if isinstance(value, list):
            return [comparable(item, replacements) for item in value]
        if isinstance(value, dict):
            return {
                name: (
                    datetime.fromisoformat(item).utcoffset()
                    if name == "released_at" and item is not None
                    else comparable(item, replacements)
                )
                for name, item in value.items()
                if name not in {"created_at", "updated_at"}
            }
        return replacements.get(value, value) if isinstance(value, str) else value

    actual_ids = {value: ":" + name for name, value in ids.items()}
    original_ids = {value: ":" + name for name, value in reference["ids"].items()}
    for case, actual, original in zip(cases, rows, reference["rows"], strict=True):
        assert comparable(actual, actual_ids) == comparable(original, original_ids), (
            case[:3]
        )
