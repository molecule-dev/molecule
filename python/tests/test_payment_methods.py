"""Verify saved instruments through owner-scoped SQL and ASGI boundaries."""

import asyncio
from secrets import token_urlsafe

import httpx
import pytest

from molecule_api.bonds.capture_payments import PaymentsCapture
from molecule_api.bonds.memory_rate_limit import MemoryRateLimit
from molecule_api.http import ApiError
from molecule_api.project import from_environment
from molecule_api.rate_limit import RateLimitOptions
from molecule_api.server import PAYMENT_METHOD, USER


async def account(client, email):
    created = await client.post(
        "/api/users", json={"email": email, "password": "validpassword"}
    )
    assert created.status_code == 201
    data = created.json()
    return data["user"]["id"], {"Authorization": f"Bearer {data['accessToken']}"}


async def test_saved_instruments_require_the_bonded_customer_and_preserve_one_default(
    resource_database, monkeypatch
):
    seed = token_urlsafe(48)
    monkeypatch.setenv("JWT_PRIVATE_KEY", seed)
    monkeypatch.setenv("JWT_PUBLIC_KEY", seed)
    monkeypatch.setenv("JWT_ALGORITHM", "HS256")
    provider = PaymentsCapture()
    limiter = MemoryRateLimit(RateLimitOptions(maximum=2))
    app = from_environment(
        resource_database,
        [USER, PAYMENT_METHOD],
        providers={"rate-limit": limiter},
        named_providers={"payments": {"stripe": provider}},
    )
    base = "/api/me/payment-methods"
    async with (
        app.router.lifespan_context(app),
        httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app), base_url="http://test"
        ) as client,
    ):
        assert (await client.get(base)).status_code == 401
        member, auth = await account(client, "member@example.test")
        other, other_auth = await account(client, "other@example.test")
        service = app.state.bonds.get("payment-method")
        assert (await client.get(base, headers=auth)).json() == []
        setup = await client.post(f"{base}/setup-intent", headers=auth)
        assert setup.status_code == 201
        assert setup.headers["Cache-Control"] == "no-store"
        assert setup.headers["RateLimit-Remaining"] == "1"
        intent = setup.json()
        assert intent["provider"] == "stripe"
        retry = await client.post(f"{base}/setup-intent", headers=auth)
        assert retry.status_code == 201
        assert retry.json()["customerId"] == intent["customerId"]
        assert (
            await client.post(f"{base}/setup-intent", headers=auth)
        ).status_code == 429
        other_setup = await client.post(f"{base}/setup-intent", headers=other_auth)
        assert other_setup.status_code == 201
        assert other_setup.json()["customerId"] != intent["customerId"]
        first = provider.confirm_setup_intent(intent["id"], last4="1212")
        external_id = first.details["id"]
        with pytest.raises(ApiError) as wrong_owner:
            await service.attach_payment_method(other, external_id)
        assert wrong_owner.value.status == 404
        attachment = await service.attach_payment_method(member, external_id)
        assert attachment["providerCustomerId"] == intent["customerId"]
        assert attachment["last4"] == "1212" and attachment["isDefault"]
        assert (await service.attach_payment_method(member, external_id))[
            "id"
        ] == attachment["id"]
        second_intent = await provider.create_setup_intent(
            {"customerId": intent["customerId"]}
        )
        second = provider.confirm_setup_intent(second_intent["id"], last4="3434")
        alternate = await service.attach_payment_method(member, second.details["id"])
        assert not alternate["isDefault"]
        target = f"{base}/{alternate['id']}"
        assert (
            await client.put(f"{target}/default", headers=other_auth)
        ).status_code == 404
        assert (await client.delete(target, headers=other_auth)).status_code == 404
        assert (await client.get(base, headers=other_auth)).json() == []
        assert (await client.put(f"{target}/default", headers=auth)).json()["isDefault"]
        methods = (await client.get(base, headers=auth)).json()
        assert [method["last4"] for method in methods] == ["3434", "1212"]
        assert sum(method["isDefault"] for method in methods) == 1
        assert all("clientSecret" not in method for method in methods)
        await asyncio.gather(
            service.set_default_payment_method(member, alternate["id"]),
            service.set_default_payment_method(member, attachment["id"]),
        )
        assert (
            sum(
                method["isDefault"]
                for method in await service.list_payment_methods(member)
            )
            == 1
        )
        assert (await client.delete(target, headers=auth)).status_code == 204
        assert (await client.delete(target, headers=auth)).status_code == 404
        assert (
            provider.get_captured().payment_methods[second.details["id"]].customer_id
            is None
        )
