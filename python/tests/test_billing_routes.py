"""Verify the public billing router through authenticated ASGI requests."""

import os
from datetime import UTC, datetime, timedelta
from secrets import token_urlsafe
from urllib.parse import parse_qs, urlsplit

import httpx
import pytest
from fastapi import FastAPI
from molecule_api.billing_routes import (
    BILLING_ROUTES_SECRET_DEFINITIONS,
    BillingRoutesOptions,
    TierDef,
    create_billing_routes,
    define_tiers,
)
from molecule_api.bond import BondRegistry
from molecule_api.bonds.capture_payments import PaymentsCapture
from molecule_api.bonds.stripe_payments import StripePayments
from molecule_api.project import from_environment
from molecule_api.secrets import Secrets
from molecule_api.server import PAYMENT, USER

_TIERS = define_tiers(
    (
        TierDef("free", "Free", limits={"seats": 1}),
        TierDef(
            "team",
            "Team",
            ("More seats",),
            description="Built for small teams",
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


async def test_original_billing_route_wire_contract(run_original_provider, monkeypatch):
    fixture = os.getenv("MOLECULE_TEST_EXPRESS_SERVER_JS_DIR")
    if not fixture:
        pytest.skip("The pinned Express dependency fixture is required")
    origin = "https://app.example.test"
    cases = [
        ("GET", "/billing/tiers", False, None),
        ("GET", "/billing/status", False, None),
        ("GET", "/billing/status", True, None),
        ("POST", "/billing/checkout", True, {}),
        ("POST", "/billing/checkout", True, {"priceId": "price_team"}),
        ("POST", "/billing/checkout", True, {"priceId": "price_team_year"}),
        ("POST", "/billing/portal", True, {"returnPath": "/settings?from=billing"}),
        ("POST", "/billing/portal", True, {"returnUrl": "https://other.example.test/"}),
        ("POST", "/billing/cancel", True, None),
        ("GET", "/receipt/tiers", False, None),
        ("POST", "/receipt/checkout", True, {"priceId": "price_team"}),
        ("POST", "/receipt/portal", True, None),
    ]
    original = await run_original_provider(
        "middleware/billing-routes",
        """
        const {once} = await import('node:events');
        const {default:express} = await import('express');
        const {bond} = await import('@molecule/api-bond');
        process.env.APP_ORIGIN = data.origin;
        const calls = [];
        let catalog;
        bond('plans', { registerPlans(plans) { catalog ??= plans; },
          findPlan: () => ({title: 'Legacy', capabilities:{premium:true}}) });
        bond('datastore', {findById: () => ({planKey:'legacy'})});
        bond('payments', 'receipt', {});
        bond('payments', 'stripe', {
          updateSubscription(args) {
            calls.push(['checkout', args.userId, args.newProductId]);
            if (args.newProductId === 'price_team_year')
              return {updated:true, subscription:{productId:'price_team_year'}};
            return {checkoutUrl:'https://pay.example.test/checkout'};
          },
          cancelSubscription({userId}) { calls.push(['cancel', userId]); return false; },
          createPortalSession({userId,returnUrl}) {
            calls.push(['portal', userId, returnUrl]);
            return {id:'fixture',url:returnUrl};
          },
        });
        const tiers = provider.defineTiers(data.tiers);
        const app = express();
        app.use(express.json());
        app.use((req,res,next) => {
          if (req.get('X-Billing-Fixture')) res.locals.session = {userId:'owner'};
          next();
        });
        app.use('/billing', provider.createBillingRoutes({tiers}));
        app.use('/receipt', provider.createBillingRoutes({tiers,providerName:'receipt'}));
        const server = app.listen(0,'127.0.0.1');
        await once(server,'listening');
        const results = [];
        try {
          for (const [method,path,auth,body] of data.cases) {
            const request = await fetch(`http://127.0.0.1:${server.address().port}${path}`, {
              method, headers:{'Content-Type':'application/json', ...(auth ? {'X-Billing-Fixture':'yes'} : {})},
              body:body === null ? undefined : JSON.stringify(body),
            });
            results.push([request.status, await request.json()]);
          }
        } finally { await new Promise(resolve => server.close(resolve)); }
        const secret = provider.billingRoutesSecretDefinitions[0];
        console.log(JSON.stringify({results, calls, catalog, secret}));
        """,
        {
            "origin": origin,
            "cases": cases,
            "tiers": [
                {
                    "id": tier.id,
                    "name": tier.name,
                    "features": tier.features,
                    **(
                        {"description": tier.description}
                        if tier.description is not None
                        else {}
                    ),
                    "limits": tier.limits,
                    **(
                        {"priceMonthly": tier.price_monthly}
                        if tier.price_monthly is not None
                        else {}
                    ),
                    **(
                        {"priceYearly": tier.price_yearly}
                        if tier.price_yearly is not None
                        else {}
                    ),
                    **(
                        {"stripePriceId": tier.stripe_price_id}
                        if tier.stripe_price_id is not None
                        else {}
                    ),
                }
                for tier in _TIERS.get_pricing_tiers()
            ],
        },
        fixtures=(fixture,),
    )
    monkeypatch.setenv("APP_ORIGIN", origin)
    bonds = BondRegistry()
    calls = []

    class Plans:
        catalog = None

        def register_plans(self, plans):
            if self.catalog is None:
                self.catalog = plans

        def find_plan(self, _):
            return {"title": "Legacy", "capabilities": {"premium": True}}

    class Users:
        async def find_one(self, table, *, id):
            assert (table, id) == ("users", "owner")
            return {"planKey": "legacy"}

    class Payment:
        provider_name = "stripe"

        async def update_subscription(self, user, product):
            calls.append(["checkout", user, product])
            if product == "price_team_year":
                return {"updated": True, "subscription": {"productId": product}}
            return {"checkoutUrl": "https://pay.example.test/checkout"}

        async def cancel_subscription(self, user):
            calls.append(["cancel", user])
            return False

        async def create_portal_session(self, user, *, return_url):
            calls.append(["portal", user, return_url])
            return {"id": "fixture", "url": return_url}

    plans = Plans()
    bonds.bond("plans", plans)
    bonds.bond(
        "payments", "receipt", type("Receipt", (), {"provider_name": "receipt"})()
    )
    bonds.bond("payments", "stripe", Payment())

    def resolve(request):
        return "owner" if request.headers.get("X-Billing-Fixture") else None

    app = FastAPI()
    app.include_router(
        create_billing_routes(
            BillingRoutesOptions(_TIERS, resolve_user_id=resolve), bonds, Users()
        ),
        prefix="/billing",
    )
    app.include_router(
        create_billing_routes(
            BillingRoutesOptions(
                _TIERS, provider_name="receipt", resolve_user_id=resolve
            ),
            bonds,
        ),
        prefix="/receipt",
    )
    results = []
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app),
        base_url=origin,
    ) as client:
        for method, path, auth, data in cases:
            reply = await client.request(
                method,
                path,
                headers={"X-Billing-Fixture": "yes"} if auth else {},
                json=data,
            )
            results.append([reply.status_code, reply.json()])
    secret = Secrets(bonds).get_secret_definition("STRIPE_SECRET_KEY")
    assert secret is BILLING_ROUTES_SECRET_DEFINITIONS[0]
    assert {
        "results": results,
        "calls": calls,
        "catalog": plans.catalog,
        "secret": {
            "key": secret.key,
            "required": secret.required,
            "description": secret.description,
            "helpUrl": secret.help_url,
            "example": secret.example,
        },
    } == original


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
            assert data[1]["description"] == "Built for small teams"
            assert data[1]["features"] == ["More seats"]
            assert "description" not in data[0] and "features" not in data[0]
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
