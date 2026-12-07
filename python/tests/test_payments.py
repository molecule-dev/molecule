"""Check the shared payment contract without creating real payment sessions."""

from dataclasses import dataclass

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
