"""Verify token privacy, subscriber state transitions, and throttling."""

import asyncio
import secrets

from fastapi.testclient import TestClient

from molecule_api.bond import BondRegistry
from molecule_api.bonds.credentials import BcryptPassword, JwtSessionTokens
from molecule_api.bonds.memory_rate_limit import MemoryRateLimit
from molecule_api.http import ApiError
from molecule_api.rate_limit import RateLimitOptions
from molecule_api.resources.subscribers import (
    Subscribers,
    is_valid_address,
    parse_metadata,
)
from molecule_api.server import SUBSCRIBER, USER, create_app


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
