"""Verify the public billing router through authenticated ASGI requests."""

from datetime import UTC, datetime, timedelta
from secrets import token_urlsafe
from urllib.parse import parse_qs, urlsplit

import httpx
import pytest
from fastapi import FastAPI

from molecule_api.billing_routes import (
    BillingRoutesOptions,
    TierDef,
    create_billing_routes,
    define_tiers,
)
from molecule_api.bond import BondRegistry
from molecule_api.bonds.capture_payments import PaymentsCapture
from molecule_api.bonds.stripe_payments import StripePayments
from molecule_api.project import from_environment
from molecule_api.server import PAYMENT, USER

_TIERS = define_tiers(
    (
        TierDef("free", "Free", limits={"seats": 1}),
        TierDef(
            "team",
            "Team",
            ("More seats",),
            price_monthly=1250,
            limits={"seats": 5},
            stripe_price_id="price_team",
        ),
        TierDef(
            "team_year",
            "Team (Yearly)",
            price_yearly=12000,
            stripe_price_id="price_team_year",
        ),
    )
)


async def test_billing_router_captures_owner_checkout_and_reports_stored_tier(
    resource_database, monkeypatch
):
    seed = token_urlsafe(48)
    monkeypatch.setenv("JWT_PRIVATE_KEY", seed)
    monkeypatch.setenv("JWT_PUBLIC_KEY", seed)
    monkeypatch.setenv("JWT_ALGORITHM", "HS256")
    monkeypatch.setenv("APP_ORIGIN", "https://app.example.test")
    capture = PaymentsCapture()
    app = from_environment(
        resource_database,
        [USER, PAYMENT],
        providers={"billing-routes": BillingRoutesOptions(_TIERS)},
        named_providers={"payments": {"stripe": capture}},
    )

    async with (
        app.router.lifespan_context(app),
        httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app), base_url="https://api.test"
        ) as client,
    ):
        base = "/api/billing"
        tiers = (await client.get(f"{base}/tiers")).json()["data"]
        assert [tier["prices"][0] for tier in tiers] == [
            {"period": "month", "price": "$0", "stripePriceId": None},
            {"period": "month", "price": "$12.50/mo", "stripePriceId": "price_team"},
            {"period": "year", "price": "$120/yr", "stripePriceId": "price_team_year"},
        ]
        denied = await client.get(f"{base}/status")
        assert denied.status_code == 401
        assert denied.json() == {
            "code": "auth.unauthorized",
            "message": "Authentication required.",
        }
        created = await client.post(
            "/api/users",
            json={"email": "billing@example.test", "password": "valid-password"},
        )
        assert created.status_code == 201
        data = created.json()
        user_id = data["user"]["id"]
        auth = {"Authorization": f"Bearer {data['accessToken']}"}
        current = await client.get(f"{base}/status", headers=auth)
        assert current.headers["Cache-Control"] == "no-store"
        assert current.json() == {
            "planKey": "free",
            "category": "free",
            "name": "Free",
            "limits": {"seats": 1},
            "isFree": True,
        }
        assert (await client.post(f"{base}/checkout", headers=auth)).json()[
            "code"
        ] == "billing.invalidPriceId"
        assert (
            await client.post(
                f"{base}/checkout", headers=auth, json={"priceId": "different"}
            )
        ).json()["code"] == "billing.unknownPriceId"
        assert not capture.get_captured().checkouts

        checkout = await client.post(
            f"{base}/checkout", headers=auth, json={"priceId": "price_team"}
        )
        assert (
            checkout.status_code == 200
            and checkout.headers["Cache-Control"] == "no-store"
        )
        target = urlsplit(checkout.json()["checkoutUrl"])
        sid = parse_qs(target.query)["sessionId"][0]
        verified = await client.get(
            f"/api/users/{user_id}/verify-payment/stripe",
            headers=auth,
            params={"subscriptionId": sid},
        )
        assert (
            verified.status_code == 200
            and verified.json()["props"]["planKey"] == "team"
        )
        assert (await client.get(f"{base}/status", headers=auth)).json() == {
            "planKey": "team",
            "category": "team",
            "name": "Team",
            "limits": {"seats": 5},
            "isFree": False,
        }
        changed = await client.post(
            f"{base}/checkout", headers=auth, json={"priceId": "price_team_year"}
        )
        assert changed.status_code == 200 and changed.json()["updated"] is True
        assert "subscription" in changed.json()

        for payload, expected in (
            (
                {"returnPath": "/billing?source=settings"},
                "https://app.example.test/billing?source=settings",
            ),
            (
                {"returnUrl": "https://app.example.test/settings"},
                "https://app.example.test/settings",
            ),
            ({"returnPath": "/%2Foutside.example.test"}, "https://app.example.test"),
            (
                {"returnUrl": "https://outside.example.test/billing"},
                "https://app.example.test",
            ),
        ):
            portal = await client.post(f"{base}/portal", headers=auth, json=payload)
            assert portal.json() == {"url": expected}
        canceled = await client.post(f"{base}/cancel", headers=auth)
        assert canceled.json() == {"canceled": True}
        assert (await capture.verify_subscription(sid))["autoRenews"] is False

        await app.state.store.update(
            "users",
            {"planExpiresAt": datetime.now(UTC) - timedelta(days=1)},
            id=user_id,
        )
        assert (await client.get(f"{base}/status", headers=auth)).json()[
            "isFree"
        ] is True


async def test_billing_provider_selection_overrides_and_safe_failure(monkeypatch):
    monkeypatch.delenv("STRIPE_SECRET_KEY", raising=False)
    stripe = StripePayments()
    bonds = BondRegistry()
    bonds.bond("payments", "stripe", stripe)

    class ReceiptProvider:
        provider_name = "receipt"

    bonds.bond("payments", "receipt", ReceiptProvider())
    app = FastAPI()
    overrides = BillingRoutesOptions(
        _TIERS,
        resolve_user_id=lambda _: "owner",
        resolve_status=lambda _, __: {
            "planKey": "custom",
            "category": "team",
            "name": "Custom",
            "limits": {},
            "isFree": False,
        },
        format_price=lambda cents, period: f"{cents} {period}",
    )
    app.include_router(create_billing_routes(overrides, bonds), prefix="/billing")
    receipt_options = BillingRoutesOptions(
        _TIERS,
        provider_name="receipt",
        resolve_user_id=lambda _: "owner",
        get_pricing_tiers=lambda: [
            {
                "key": "team",
                "name": "Team",
                "limits": {},
                "prices": [
                    {
                        "period": "month",
                        "price": "$12.50",
                        "stripePriceId": "price_team",
                        "savings": "Sample",
                    }
                ],
            }
        ],
    )
    app.include_router(create_billing_routes(receipt_options, bonds), prefix="/receipt")
    try:
        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app), base_url="https://api.test"
        ) as client:
            data = (await client.get("/billing/tiers")).json()["data"]
            assert data[1]["prices"][0]["price"] == "1250 month"
            assert (await client.get("/billing/status")).json()["planKey"] == "custom"
            checkout = await client.post(
                "/billing/checkout", json={"priceId": "price_team"}
            )
            assert (
                checkout.status_code == 503
                and checkout.json()["code"] == "config.notConfigured"
            )
            receipt_prices = (await client.get("/receipt/tiers")).json()["data"][0][
                "prices"
            ]
            assert (
                receipt_prices[0]["stripePriceId"] is None
                and receipt_prices[0]["savings"] == "Sample"
            )
            unavailable = await client.post(
                "/receipt/checkout", json={"priceId": "price_team"}
            )
            assert (
                unavailable.status_code == 503
                and unavailable.json()["code"] == "billing.providerUnavailable"
            )
            portal = await client.post("/receipt/portal")
            assert (
                portal.status_code == 501
                and portal.json()["code"] == "billing.portalNotSupported"
            )
    finally:
        await stripe.close()


def test_billing_tier_accessor_validates_order_and_identifiers():
    assert _TIERS.require_tier("team").name == "Team"
    assert _TIERS.tier_at_least("team_year", "team")
    assert not _TIERS.tier_at_least("team", "team_year")
    with pytest.raises(LookupError, match="Unknown billing tier"):
        _TIERS.require_tier("missing")
    with pytest.raises(ValueError, match="Duplicate billing tier"):
        define_tiers((TierDef("free", "Free"), TierDef("free", "Duplicate")))
