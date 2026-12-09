"""Check the shared payment contract without creating real payment sessions."""

import json
import shutil
import subprocess
from dataclasses import dataclass
from pathlib import Path

import pytest
from molecule_api.bond import BondRegistry
from molecule_api.http import ApiError
from molecule_api.payments import (
    CheckoutRedirectUrls,
    Payments,
    is_active_status,
    is_config_not_configured_error,
    resolve_app_origin,
    resolve_billing_portal_return_url,
    resolve_checkout_redirect_urls,
)
from molecule_api.secrets import Secrets


def test_named_providers_status_checks_and_configuration_errors():
    @dataclass
    class Provider:
        provider_name: str

    bonds = BondRegistry()
    payments = Payments(bonds)
    stripe, store = Provider("stripe"), Provider("store")
    payments.set_provider(stripe)
    payments.set_provider(store)
    assert payments.get_provider("stripe") is stripe
    assert payments.get_provider("unknown") is None
    assert payments.get_providers() == {"stripe": stripe, "store": store}
    assert not Payments(BondRegistry()).get_providers()
    assert all(is_active_status(status) for status in ("active", "trialing"))
    assert not any(
        is_active_status(status)
        for status in (
            "canceled",
            "expired",
            "past_due",
            "pending",
            "paused",
            "unknown",
        )
    )
    config = Secrets(bonds).config_not_configured_error(
        "PROVIDER_TEST_CREDENTIAL", "Payment verification"
    )
    assert is_config_not_configured_error(config)
    assert config.response().status_code == 503
    assert not is_config_not_configured_error(
        ApiError(503, "user.payment.verificationFailed", "Could not verify")
    )


def test_checkout_uses_browser_origin_and_keeps_provider_placeholder():
    settings = {
        "APP_ORIGIN": "https://checkout.example.test/",
        "ORIGIN": "https://unused.example.test",
        "PAYMENTS_PLAN_UPDATED_PATH": "account/updated",
        "PAYMENTS_CHECKOUT_CANCEL_PATH": "/billing?didCancel=1",
    }
    assert resolve_checkout_redirect_urls(
        "stripe", "{CHECKOUT_SESSION_ID}", env=settings
    ) == CheckoutRedirectUrls(
        "https://checkout.example.test/account/updated?provider=stripe&sessionId={CHECKOUT_SESSION_ID}",
        "https://checkout.example.test/billing?didCancel=1",
        "https://checkout.example.test",
        False,
    )
    assert (
        resolve_checkout_redirect_urls("pay&pal", env={}).success_url
        == "http://localhost:3000/plan-updated?provider=pay%26pal"
    )
    assert (
        resolve_app_origin({"ORIGIN": "https://site.example.test/"}).app_origin
        == "https://site.example.test"
    )
    assert resolve_app_origin({"PORT": "4030"}).app_origin == "http://localhost:3030"
    assert resolve_app_origin({"PORT": "invalid"}).using_fallback_origin
    with pytest.raises(ValueError, match="placeholder"):
        resolve_checkout_redirect_urls("stripe", "id#new-origin", env=settings)


def test_billing_returns_to_a_path_on_the_configured_origin():
    settings = {
        "APP_ORIGIN": "https://app.example.test",
        "PAYMENTS_BILLING_RETURN_PATH": "account",
    }
    assert (
        resolve_billing_portal_return_url("/billing?tab=history#year", env=settings)
        == "https://app.example.test/billing?tab=history#year"
    )
    for path in (
        "//other.example.test/",
        "/%2fother.example.test",
        "/%5cother.example.test",
        "https://other.example.test",
        "/%0aexample.test",
    ):
        assert (
            resolve_billing_portal_return_url(path, env=settings)
            == "https://app.example.test/account"
        )
    with pytest.raises(ValueError, match="same-origin"):
        resolve_checkout_redirect_urls(
            "stripe",
            env={**settings, "PAYMENTS_CHECKOUT_CANCEL_PATH": "//other.example.test"},
        )
    for origin in (
        "https://app.example.test/wrong",
        "https://user@app.example.test",
        "https://site example.test",
        "https://site.example.test:bad",
    ):
        with pytest.raises(ValueError):
            resolve_app_origin({"APP_ORIGIN": origin})


def test_portable_payment_helpers_match_typescript_for_valid_settings():
    node = shutil.which("node")
    source = Path(__file__).resolve().parents[2] / "packages/api/core/payments/src"
    if node is None or not source.is_dir():
        pytest.skip("Node and the original core payment helpers are required")
    examples = [
        {"env": {"PORT": "0xFBE"}, "provider": "card&wallet", "path": "/pricing"},
        {"env": {"PORT": "4.03e3"}, "provider": "cash", "path": None},
        {"env": {}, "provider": "card", "path": "//elsewhere.example.test"},
        {
            "env": {
                "APP_ORIGIN": "https://shop.example.test///",
                "ORIGIN": "https://unused.example.test",
                "PAYMENTS_PLAN_UPDATED_PATH": "account/upgraded",
                "PAYMENTS_CHECKOUT_CANCEL_PATH": "plans?canceled=1",
                "PAYMENTS_BILLING_RETURN_PATH": "account",
            },
            "provider": "stripe",
            "token": "{CHECKOUT_SESSION_ID}",
            "path": "/billing?tab=history#current",
        },
    ]
    errors = [
        None,
        {"errorKey": "config.notConfigured", "statusCode": 503},
        {"errorKey": "config.notConfigured", "statusCode": 500},
        {"errorKey": "config.notConfigured", "statusCode": True},
        {"errorKey": "config.notConfigured", "statusCode": "503"},
        {"errorKey": "payments.timeout", "statusCode": 503},
        {"errorKey": "config.notConfigured"},
    ]
    statuses = [
        "active",
        "trialing",
        "canceled",
        "expired",
        "past_due",
        "pending",
        "paused",
        "unknown",
    ]
    oracle = subprocess.run(
        [
            node,
            "--input-type=module",
            "-e",
            """
        import { readFileSync } from 'node:fs';
        const root = process.argv[1];
        const { resolveCheckoutRedirectUrls, resolveBillingPortalReturnUrl } = await import(`${root}/redirect.ts`);
        const { isConfigNotConfiguredError } = await import(`${root}/errors.ts`);
        const { isActiveStatus } = await import(`${root}/subscription.ts`);
        const { examples, errors, statuses } = JSON.parse(readFileSync(0, 'utf8'));
        const redirects = examples.map(({ env, provider, token, path }) => {
          for (const key of ['APP_ORIGIN', 'ORIGIN', 'PORT', 'PAYMENTS_PLAN_UPDATED_PATH',
            'PAYMENTS_CHECKOUT_CANCEL_PATH', 'PAYMENTS_BILLING_RETURN_PATH']) delete process.env[key];
          Object.assign(process.env, env);
          return { ...resolveCheckoutRedirectUrls({ provider, sessionIdToken: token }),
            portal: resolveBillingPortalReturnUrl(path) };
        });
        console.log(JSON.stringify({ redirects, errors: errors.map(isConfigNotConfiguredError),
          statuses: statuses.map(isActiveStatus) }));
        """,
            source.as_uri(),
        ],
        input=json.dumps(
            {"examples": examples, "errors": errors, "statuses": statuses}
        ),
        capture_output=True,
        text=True,
        check=True,
        timeout=15,
    )
    redirects = []
    for case in examples:
        result = resolve_checkout_redirect_urls(
            case["provider"], case.get("token"), env=case["env"]
        )
        redirects.append(
            {
                "successUrl": result.success_url,
                "cancelUrl": result.cancel_url,
                "appOrigin": result.app_origin,
                "usingFallbackOrigin": result.using_fallback_origin,
                "portal": resolve_billing_portal_return_url(
                    case["path"], env=case["env"]
                ),
            }
        )
    assert {
        "redirects": redirects,
        "errors": list(map(is_config_not_configured_error, errors)),
        "statuses": list(map(is_active_status, statuses)),
    } == json.loads(oracle.stdout)
