"""Trusted account provisioning and public profile projection on real databases."""

import asyncio
import os
from contextlib import asynccontextmanager
from importlib.resources import files
from secrets import token_urlsafe
from uuid import uuid4

import pytest
from fastapi import Request, Response
from httpx import ASGITransport, AsyncClient
from molecule_api.bond import BondRegistry
from molecule_api.bonds.credentials import BcryptPassword, JwtSessionTokens
from molecule_api.bonds.sqlite import SQLitePool
from molecule_api.database import DataStore
from molecule_api.resources.user_profiles import get_public_profiles
from molecule_api.resources.user_provisioning import (
    USER_RESOURCE,
    create_user_resource,
    provision_user,
)
from molecule_api.server import USER, create_app
from molecule_api.session import AuthOptions

SCHEMAS = files("molecule_api").joinpath("schemas")


async def test_trusted_user_provisioning_matches_original(
    resource_database, run_original_resource_database
):
    password = token_urlsafe(24)
    replacement = token_urlsafe(24)
    credential_inputs = {"password": password, "replacement": replacement}
    original = await run_original_resource_database(
        "user",
        """
        const {setProvider} = await import('@molecule/api-password');
        const {resource} = await loadApiProvider(name, fixtures, 'resource');
        const {getPublicProfiles} = await loadApiProvider(name, fixtures, 'profiles');
        const {createHash} = await import('node:crypto');
        setProvider({hash: async input => createHash('sha256').update(input).digest('hex')});
        const provision = args => provider.provisionUser(resource,args);
        const summarize = item => 'props' in item
          ? [item.status,item.hasPassword,item.props.username ?? null,item.props.email ?? null,
             Object.hasOwn(item.props,'passwordHash'),Object.hasOwn(item.props,'oauthId')]
          : [item.status,item.reason,item.errorKey];
        try {
          const owner = await provision({props:{username:'  owner  ',email:'Owner@Example.TEST',name:'Owner'},
            password:data.password});
          const author = await provision({props:{username:'author',email:'author@example.test'}});
          const cases = [
            owner, author,
            await provision({props:{username:'owner'},password:data.replacement}),
            await provision({props:{username:'owner',email:'author@example.test'}}),
            await provision({props:{username:'name with spaces'}}),
            await provision({props:{name:'Without identity'}}),
            await provision({props:{username:'tiny'},password:'short'}),
            await provision({props:{username:'another'},completeId:owner.id}),
            await provision({props:{username:'author'},completeId:author.id,password:data.replacement}),
            await provision({props:{username:'author'},completeId:author.id,password:data.password}),
          ];
          const profiles = await getPublicProfiles([owner.id,owner.id,author.id,data.absent]);
          const profile = row => {
            const {id, ...fields} = row;
            return fields;
          };
          const secrets = await database.findById('usersSecrets', owner.id);
          console.log(JSON.stringify({
            status:cases.map(summarize),
            profile:[profile(profiles.get(owner.id)),profile(profiles.get(author.id))],
            count:profiles.size, noDevices:!(await database.findMany('devices',{})).length,
            credentialUnchanged:secrets.passwordHash === createHash('sha256').update(data.password).digest('hex'),
          }));
        } finally { await pool.end(); }
        """,
        ("users.sql", "usersSecrets.sql", "devices.sql"),
        {**credential_inputs, "absent": str(uuid4())},
        entry="provisioning",
    )
    await resource_database.migrate(
        [
            SCHEMAS.joinpath(name).read_text()
            for name in ("users.sql", "usersSecrets.sql", "devices.sql")
        ]
    )
    store = DataStore(resource_database)
    passwords = BcryptPassword(4)

    async def provision(props, **options):
        return await provision_user(store, passwords, props, **options)

    def summarize(item):
        if "props" in item:
            props = item["props"]
            return [
                item["status"],
                item["hasPassword"],
                props.get("username"),
                props.get("email"),
                "passwordHash" in props,
                "oauthId" in props,
            ]
        return [item["status"], item["reason"], item["errorKey"]]

    try:
        owner = await provision(
            {"username": "  owner  ", "email": "Owner@Example.TEST", "name": "Owner"},
            password=password,
        )
        author = await provision({"username": "author", "email": "author@example.test"})
        assert owner["status"] == author["status"] == "created"
        cases = [
            owner,
            author,
            await provision({"username": "owner"}, password=replacement),
            await provision({"username": "owner", "email": "author@example.test"}),
            await provision({"username": "name with spaces"}),
            await provision({"name": "Without identity"}),
            await provision({"username": "tiny"}, password="short"),
            await provision({"username": "another"}, complete_id=owner["id"]),
            await provision(
                {"username": "author"}, complete_id=author["id"], password=replacement
            ),
            await provision(
                {"username": "author"}, complete_id=author["id"], password=password
            ),
        ]
        profiles = await get_public_profiles(
            store, [owner["id"], owner["id"], author["id"], str(uuid4())]
        )
        private = await store.find_by_id("usersSecrets", owner["id"])
        assert private is not None
        assert {
            "status": [summarize(item) for item in cases],
            "profile": [
                {
                    key: value
                    for key, value in profiles[item["id"]].items()
                    if key != "id"
                }
                for item in [owner, author]
            ],
            "count": len(profiles),
            "noDevices": await store.count("devices") == 0,
            "credentialUnchanged": await passwords.verify(
                password, private["passwordHash"]
            ),
        } == original
        constrained = create_user_resource(oauth_servers=["github"], plan_keys=["free"])
        invalid = await provision(
            {"username": "oauth", "oauthServer": "google"}, resource=constrained
        )
        assert invalid["status"] == "failed" and invalid["reason"] == "invalidProps"
        assert await get_public_profiles(store, []) == {}
    finally:
        await resource_database.close()


async def test_credential_write_rolls_back_or_leaves_a_recoverable_partial():
    class SequentialStore(DataStore):
        """Exercise the credential write after a provider declines transactions."""

        @asynccontextmanager
        async def transaction(self):
            raise NotImplementedError
            yield

    passwords = BcryptPassword(4)
    password = token_urlsafe(24)
    for store_type in (DataStore, SequentialStore):
        pool = SQLitePool(":memory:")
        store = store_type(pool)
        try:
            await pool.migrate([SCHEMAS.joinpath("users.sql").read_text()])
            result = await provision_user(
                store, passwords, {"username": "partial"}, password=password
            )
            if store_type is DataStore:
                assert (
                    result["status"] == "failed"
                    and result["reason"] == "credentialsFailed"
                )
                assert await store.count("users") == 0
                continue
            assert (
                result["status"] == "partial" and result["recovery"]["passwordRequired"]
            )
            user_id = result["id"]
            await pool.migrate([SCHEMAS.joinpath("usersSecrets.sql").read_text()])
            retry = await provision_user(
                store, passwords, {"username": "partial"}, password=password
            )
            assert retry["status"] == "existing" and not retry["hasPassword"]
            results = await asyncio.gather(
                *(
                    provision_user(
                        store,
                        passwords,
                        {"username": "partial"},
                        password=password,
                        complete_id=user_id,
                        resource=USER_RESOURCE,
                    )
                    for _ in range(5)
                )
            )
            assert (
                sorted(item["status"] for item in results)
                == ["completed"] + ["existing"] * 4
            )
            assert (await store.find_by_id("usersSecrets", user_id))["passwordHash"]
        finally:
            await pool.close()


async def test_custom_account_envelopes_share_the_live_user_and_device_contract(
    resource_database,
):
    key, password = token_urlsafe(40), token_urlsafe(24)
    bonds = BondRegistry()
    bonds.bond("database", resource_database)
    bonds.bond("password", BcryptPassword(4))
    bonds.bond("jwt", JwtSessionTokens(key, key, "HS256"))
    app = create_app(bonds, [USER], auth=AuthOptions(allow_cookie_session=True))

    @app.post("/fixture/signup")
    async def signup(request: Request, response: Response):
        values = (await request.json())["account"]
        result = await app.state.user_accounts.create_account(values, request, response)
        response.status_code = 201 if result["ok"] else result["statusCode"]
        return (
            {"user": result["user"]} if result["ok"] else {"reason": result["reason"]}
        )

    @app.post("/fixture/login")
    async def login(request: Request, response: Response):
        values = (await request.json())["account"]
        result = await app.state.user_accounts.sign_in(values, request, response)
        response.status_code = 200 if result["ok"] else result["statusCode"]
        return (
            {"user": result["user"]} if result["ok"] else {"reason": result["reason"]}
        )

    async with app.router.lifespan_context(app):
        accounts = app.state.user_accounts
        async with AsyncClient(
            transport=ASGITransport(app=app), base_url="http://fixture.test"
        ) as client:
            requested = {
                "username": "programmatic",
                "password": password,
                "planKey": "spoofed",
            }
            created = await client.post("/fixture/signup", json={"account": requested})
            assert created.status_code == 201
            user = created.json()["user"]
            assert user["planKey"] is None and "passwordHash" not in user
            assert created.headers.get("authorization") and created.headers.get_list(
                "set-cookie"
            )
            assert (await client.get("/api/users/me")).json()["props"]["id"] == user[
                "id"
            ]
            assert await accounts.check_password(user["id"], password) is True
            assert await accounts.check_password(str(uuid4()), password) is False
            assert (await client.post("/api/users/logout")).status_code == 200
            denied = await client.post(
                "/fixture/login",
                json={
                    "account": {
                        "username": "programmatic",
                        "password": token_urlsafe(24),
                    },
                },
            )
            assert denied.status_code == 403 and denied.json() == {
                "reason": "invalid-credentials"
            }
            assert "authorization" not in denied.headers
            signed_in = await client.post("/fixture/login", json={"account": requested})
            assert (
                signed_in.status_code == 200
                and signed_in.json()["user"]["id"] == user["id"]
            )
            issued = Response()
            token = await accounts.issue_session(
                user["id"], issued, device_name="Trusted connection"
            )
            assert issued.headers["authorization"] == f"Bearer {token}"
            client.cookies.clear()
            viewer = await client.get(
                "/api/users/me",
                headers={"Authorization": issued.headers["authorization"]},
            )
            assert (
                viewer.status_code == 200 and viewer.json()["props"]["id"] == user["id"]
            )


async def test_unadapted_credentials_get_the_original_route_errors(
    run_original_provider,
):
    fixture = os.getenv("MOLECULE_TEST_RESOURCE_JS_DIR")
    if not fixture:
        pytest.skip("The pinned user resource fixture is required")
    key, password = token_urlsafe(40), token_urlsafe(24)
    account = {"username": "fixture", "password": password}
    cases = [
        ("signup", {"user": account}),
        ("signup", {**account, "username": "-fixture"}),
        ("login", {"account": account}),
        (
            "login",
            {"user": {"email": "fixture@example.test", "passwordResetToken": password}},
        ),
    ]
    original = await run_original_provider(
        "resources/user",
        """
        const {create} = await loadApiProvider(name, fixtures, 'handlers/create');
        const resource = {name:'User',tableName:'users'};
        const handlers = {signup:create(resource),login:provider.logIn(resource)};
        const statuses = [];
        for (const [route,body] of data.cases) {
          const response = await handlers[route]({body}, {});
          statuses.push([response.statusCode,response.body]);
        }
        console.log(JSON.stringify(statuses));
        """,
        {"cases": cases},
        fixtures=(fixture,),
        entry="handlers/logIn",
    )
    bonds = BondRegistry()
    bonds.bond("database", SQLitePool(":memory:"))
    bonds.bond("password", BcryptPassword(4))
    bonds.bond("jwt", JwtSessionTokens(key, key, "HS256"))
    app = create_app(bonds, [USER])
    paths = {"signup": "/api/users", "login": "/api/users/log-in"}
    actual = []
    async with app.router.lifespan_context(app):
        async with AsyncClient(
            transport=ASGITransport(app=app), base_url="http://fixture.test"
        ) as client:
            for route, body in cases:
                response = await client.post(paths[route], json=body)
                actual.append([response.status_code, response.json()])
        assert await DataStore(bonds.require("database")).count("users") == 0
    assert actual == original
