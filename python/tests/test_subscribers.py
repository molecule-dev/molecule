"""Verify token privacy, subscriber state transitions, and throttling."""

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
from molecule_api.bonds.memory_rate_limit import MemoryRateLimit
from molecule_api.http import ApiError
from molecule_api.permissions import Permissions
from molecule_api.rate_limit import RateLimitOptions
from molecule_api.resources.subscribers import (
    SUBSCRIBER_ADMIN_PERMISSION,
    SUBSCRIBER_CHANNELS,
    SUBSCRIBER_PERMISSION_ACTION,
    SUBSCRIBER_PERMISSION_RESOURCE,
    SUBSCRIBER_STATUSES,
    Subscribers,
    generate_token,
    is_subscriber_admin,
    is_subscriber_channel,
    is_subscriber_status,
    is_valid_address,
    parse_metadata,
    public_subscriber,
)
from molecule_api.server import SUBSCRIBER, USER, create_app
from molecule_api.session import Session


def _bonds(database):
    key = secrets.token_hex(32)
    bonds = BondRegistry()
    bonds.bond("database", database)
    bonds.bond("jwt", JwtSessionTokens(key, key, "HS256"))
    bonds.bond("password", BcryptPassword(4))
    return bonds


def test_subscriber_validation_and_legacy_metadata():
    assert is_valid_address("email", "contact@example.test")
    assert is_valid_address("sms", "+15555550123")
    assert is_valid_address("webhook", "https://receiver.example.test/events")
    assert not is_valid_address("email", "missing-domain")
    assert not is_valid_address("sms", "01234567")
    assert not is_valid_address("webhook", "ftp://receiver.example.test")
    assert parse_metadata('{"legacy":true}') == {"legacy": True}
    assert parse_metadata("not JSON") is None
    assert parse_metadata("false") is None


async def test_subscriber_utilities_and_admin_claims_match_typescript():
    node = shutil.which("node")
    directory = (
        Path(__file__).resolve().parents[2] / "packages/api/resources/subscriber/src"
    )
    if not node or not directory.is_dir():
        pytest.skip("Node and the original subscriber helpers are required")
    addresses = [
        ("email", "person@example.test"),
        ("email", "a\ufeff@example.test"),
        ("email", "a\u0085@example.test"),
        ("sms", "+15555550123"),
        ("sms", "01234567"),
        ("sms", "+15555550123\n"),
        ("webhook", "HTTPS://example.test/events\n"),
        ("webhook", "http://\n"),
        ("webhook", "ftp://example.test"),
        ("invalid", "person@example.test"),
    ]
    metadata = [None, {}, [1, True], "[4]", '"hello"', '{"ok":true}', '{"x":NaN}']
    claims = [
        None,
        {"isAdmin": True},
        {"userId": "viewer"},
        {"userId": "viewer", "isAdmin": True},
        {"userId": "viewer", "isAdmin": "true"},
        {"userId": "viewer", "role": "admin"},
        {"userId": "viewer", "roles": ["admin"]},
        {"userId": "viewer", "permissions": ["subscriber:manage"]},
        {"userId": "viewer", "permissions": ["tag:manage"]},
    ]
    row = {
        "id": "fixture",
        "channel": "email",
        "address": "person@example.test",
        "topic": "weekly",
        "status": "confirmed",
        "metadata": '{"ok":true}',
        "confirmedAt": "published",
        "unsubscribedAt": None,
        "createdAt": "created",
        "updatedAt": "updated",
        "confirmToken": "fixture",
        "unsubscribeToken": "fixture",
    }
    values = [
        None,
        {},
        "email",
        "sms",
        "webhook",
        "pending",
        "confirmed",
        "unsubscribed",
    ]
    lengths = (0, 1, 2, 16, 32)
    process = await asyncio.create_subprocess_exec(
        node,
        "--input-type=module",
        "-e",
        """
        import { registerHooks } from 'node:module';
        const base = process.argv[1];
        const deps = {
          '@molecule/api-i18n': 'export const t = (_, values, options) => options.defaultValue;',
          '@molecule/api-logger': 'export const logger = { debug() {} };',
          '@molecule/api-permissions': 'export const hasProvider = () => false;',
        };
        registerHooks({ resolve(specifier, context, next) {
          if (specifier === './types.js' && context.parentURL?.startsWith(base)) {
            return next('./types.ts', context);
          }
          return deps[specifier] ? {
            url: 'data:text/javascript,' + encodeURIComponent(deps[specifier]), shortCircuit: true,
          } : next(specifier, context);
        } });
        const u = await import(base + '/utilities.ts');
        const a = await import(base + '/authorizers/index.ts');
        const types = await import(base + '/types.ts');
        const [addresses, metadata, claims, row, values, lengths] = JSON.parse(process.argv[2]);
        console.log(JSON.stringify({
          addresses: addresses.map(([channel, address]) => u.isValidAddress(channel, address)),
          metadata: metadata.map(u.parseMetadata),
          predicates: values.map(value => [u.isSubscriberChannel(value), u.isSubscriberStatus(value)]),
          admin: await Promise.all(claims.map(session => a.isSubscriberAdmin({locals: {session}}))),
          lengths: lengths.map(length => u.generateToken(length).length),
          constants: [a.SUBSCRIBER_ADMIN_PERMISSION, a.SUBSCRIBER_PERMISSION_ACTION,
            a.SUBSCRIBER_PERMISSION_RESOURCE, types.SUBSCRIBER_CHANNELS, types.SUBSCRIBER_STATUSES],
          publicView: u.toPublicSubscriber(row),
        }));
        """,
        directory.as_uri(),
        json.dumps([addresses, metadata, claims, row, values, lengths]),
        env={},
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE,
    )
    output, diagnostic = await asyncio.wait_for(process.communicate(), 10)
    assert process.returncode == 0, diagnostic.decode()
    permissions = Permissions(BondRegistry())
    sessions = [
        Session(claim.get("userId", ""), "device", None, claim) if claim else None
        for claim in claims
    ]
    assert {
        "addresses": [
            is_valid_address(channel, address) for channel, address in addresses
        ],
        "metadata": [parse_metadata(value) for value in metadata],
        "predicates": [
            [is_subscriber_channel(value), is_subscriber_status(value)]
            for value in values
        ],
        "admin": [
            await is_subscriber_admin(session, permissions) for session in sessions
        ],
        "lengths": [len(generate_token(length)) for length in lengths],
        "constants": [
            SUBSCRIBER_ADMIN_PERMISSION,
            SUBSCRIBER_PERMISSION_ACTION,
            SUBSCRIBER_PERMISSION_RESOURCE,
            list(SUBSCRIBER_CHANNELS),
            list(SUBSCRIBER_STATUSES),
        ],
        "publicView": public_subscriber(row),
    } == json.loads(output)


async def test_identical_subscriptions_are_created_at_most_once(resource_database):
    bonds = _bonds(resource_database)
    app = create_app(bonds, [SUBSCRIBER])
    subscribers = bonds.require("subscriber", as_type=Subscribers)
    async with app.router.lifespan_context(app):

        async def attempt():
            try:
                await subscribers.register("email", "concurrent@example.test")
                return 201
            except ApiError as error:
                return error.status

        results = await asyncio.gather(*(attempt() for _ in range(6)))
        assert sorted(results) == [201, 409, 409, 409, 409, 409]
        assert (await subscribers.page(page=1, limit=20, filters={}))["total"] == 1


def test_subscriber_routes_scope_token_issuance_and_hide_tokens(resource_database):
    bonds = _bonds(resource_database)
    tokens = bonds.require("jwt", as_type=JwtSessionTokens)
    limiter = MemoryRateLimit(RateLimitOptions(maximum=6))
    bonds.bond("rate-limit", limiter)
    app = create_app(bonds, [SUBSCRIBER, USER])
    with TestClient(app) as client:
        account = client.post(
            "/api/users",
            json={"username": "newsletter-editor", "password": "valid-password"},
        )
        assert account.status_code == 201
        client.cookies.clear()
        token = account.json()["accessToken"]
        claims = tokens.verify(token)
        owner = {"Authorization": f"Bearer {token}"}
        signed = tokens.sign({**claims, "permissions": ["subscriber:manage"]}, 60)
        admin = {"Authorization": f"Bearer {signed}"}

        url = "/api/subscribers"
        payload = {
            "channel": "email",
            "address": "newsletter@example.test",
            "topic": "weekly",
            "metadata": {"locale": "en"},
        }
        assert client.post(url, json=payload).status_code == 401
        assert client.post(url, headers=owner, json=payload).status_code == 403
        assert client.get(url, headers=owner).status_code == 403
        assert (
            client.post(
                url, headers=admin, json={**payload, "channel": "invalid"}
            ).json()["errorKey"]
            == "subscriber.error.invalidChannel"
        )
        assert (
            client.post(
                url, headers=admin, json={**payload, "address": "invalid"}
            ).json()["errorKey"]
            == "subscriber.error.invalidAddress"
        )

        response = client.post(url, headers=admin, json=payload)
        assert response.status_code == 201
        assert response.headers["cache-control"] == "no-store"
        assert response.headers["ratelimit-limit"] == "6"
        issued = response.json()
        assert set(issued) == {"subscriber", "confirmToken", "unsubscribeToken"}
        pending = issued["subscriber"]
        assert pending["status"] == "pending" and pending["metadata"] == {
            "locale": "en"
        }
        assert client.post(url, headers=admin, json=payload).status_code == 409
        other = client.post(url, headers=admin, json={**payload, "topic": "monthly"})
        assert other.status_code == 201
        assert (
            client.get(url, headers=admin, params={"channel": "sms"}).json()["total"]
            == 0
        )
        assert (
            client.get(url, headers=admin, params={"status": "unknown"}).status_code
            == 400
        )
        listing = client.get(
            url, headers=admin, params={"topic": "weekly", "page": 1, "limit": 1}
        ).json()
        assert listing == {"data": [pending], "total": 1, "page": 1, "limit": 1}
        number_forms = client.get(
            url, headers=admin, params={"page": "0x1", "limit": "1.5", "topic": ""}
        ).json()
        assert number_forms["total"] == 2 and len(number_forms["data"]) == 1
        assert number_forms["page"] == 1 and number_forms["limit"] == 1.5

        subscriber_url = f"{url}/{pending['id']}"
        assert client.get(subscriber_url, headers=admin).json() == pending
        assert client.get(subscriber_url, headers=owner).status_code == 403
        confirm_path = f"{url}/confirm/{issued['confirmToken']}"
        unsubscribe_path = f"{url}/unsubscribe/{issued['unsubscribeToken']}"
        confirmed = client.get(confirm_path)
        assert (
            confirmed.status_code == 200 and confirmed.json()["status"] == "confirmed"
        )
        assert confirmed.headers["cache-control"] == "no-store"
        assert confirmed.json()["confirmedAt"] is not None
        assert client.get(confirm_path).json() == confirmed.json()
        assert client.get(f"{url}/confirm/absent").status_code == 404
        stopped = client.post(unsubscribe_path)
        assert stopped.status_code == 200 and stopped.json()["status"] == "unsubscribed"
        assert stopped.json()["unsubscribedAt"] is not None
        assert client.post(unsubscribe_path).json() == stopped.json()
        assert client.get(confirm_path).status_code == 409
        for _ in range(2):
            assert client.get(f"{url}/confirm/absent").status_code == 404
        limited = client.get(f"{url}/confirm/absent")
        assert limited.status_code == 429 and limited.headers.get("retry-after")
        assert client.delete(subscriber_url, headers=admin).status_code == 204
        assert client.get(subscriber_url, headers=admin).status_code == 404


def test_subscriber_operation_errors_preserve_public_envelopes(
    resource_database, monkeypatch
):
    bonds = _bonds(resource_database)
    tokens = bonds.require("jwt", as_type=JwtSessionTokens)
    app = create_app(bonds, [SUBSCRIBER, USER])
    with TestClient(app, raise_server_exceptions=False) as client:
        account = client.post(
            "/api/users",
            json={"username": "fixture-editor", "password": "valid-password"},
        )
        assert account.status_code == 201
        claims = tokens.verify(account.json()["accessToken"])
        token = tokens.sign({**claims, "permissions": ["subscriber:manage"]}, 60)
        admin = {"Authorization": f"Bearer {token}"}
        client.cookies.clear()
        url = "/api/subscribers"
        record = f"{url}/{uuid4()}"

        async def unavailable(*_args, **_kwargs):
            raise OSError("Private fixture diagnostic.")

        for operation, method, path, payload, key, message, no_store in (
            (
                "register",
                "POST",
                url,
                {"channel": "email", "address": "test@example.test"},
                "create",
                "create subscriber",
                True,
            ),
            (
                "transition",
                "GET",
                f"{url}/confirm/fixture",
                None,
                "confirm",
                "confirm subscriber",
                True,
            ),
            (
                "transition",
                "POST",
                f"{url}/unsubscribe/fixture",
                None,
                "unsubscribe",
                "unsubscribe",
                True,
            ),
            ("page", "GET", url, None, "list", "list subscribers", False),
            ("get", "GET", record, None, "read", "read subscriber", False),
            ("delete", "DELETE", record, None, "delete", "delete subscriber", False),
        ):
            with monkeypatch.context() as patch:
                patch.setattr(Subscribers, operation, unavailable)
                response = client.request(method, path, headers=admin, json=payload)
            assert response.status_code == 500
            assert response.json() == {
                "error": f"Failed to {message}",
                "errorKey": f"subscriber.error.{key}Failed",
            }
            if no_store:
                assert response.headers["cache-control"] == "no-store"
