package payments

import "testing"

func TestHostedPaymentRedirects(t *testing.T) {
	redirects, err := NewRedirects(RedirectConfig{AppOrigin: "https://example.test/", Origin: "https://api.example.test",
		PlanUpdatedPath: "account/updated?platform=web&sessionId=forged", CheckoutCancel: "account/cancel", BillingReturn: "/billing"})
	if err != nil {
		t.Fatal(err)
	}
	checkout, err := redirects.Checkout("stripe", "{CHECKOUT_SESSION_ID}")
	if err != nil || checkout.SuccessURL != "https://example.test/account/updated?provider=stripe&sessionId={CHECKOUT_SESSION_ID}&platform=web" ||
		checkout.CancelURL != "https://example.test/account/cancel" || checkout.UsingFallbackOrigin {
		t.Fatal("checkout did not preserve the provider token and configured app origin")
	}
	for _, attempted := range []string{"https://outside.test", "//outside.test", `https:\outside.test`, `/%5coutside.test`, `/%2Foutside.test`, `/%0Aoutside.test`, `account`} {
		if got, err := redirects.BillingPortal(attempted); err != nil || got != "https://example.test/billing" {
			t.Error("an unsafe return path did not fall back within the app")
		}
	}
	if got, err := redirects.BillingPortal("/account?tab=receipts"); err != nil || got != "https://example.test/account?tab=receipts" {
		t.Fatal("same-origin billing return path was lost")
	}
	if _, err := redirects.Checkout("stripe", "{}&redirect=outside"); err == nil {
		t.Fatal("a malformed provider placeholder was accepted")
	}
	encoded, err := redirects.Checkout("test !'()*+&é", "")
	if err != nil || encoded.SuccessURL != "https://example.test/account/updated?provider=test%20!'()*%2B%26%C3%A9&platform=web" {
		t.Fatal("provider names must use the TypeScript URL component encoding")
	}
	for _, cfg := range []RedirectConfig{{}, {AppOrigin: "https://example.test/off-origin-path"}, {AppOrigin: "http://example.test"},
		{AppOrigin: "https://trusted.test@outside.test"}, {AppOrigin: "https://example.test", BillingReturn: "//outside.test"}} {
		if _, err := NewRedirects(cfg); err == nil {
			t.Error("unsafe redirect configuration was accepted")
		}
	}
	local, err := NewRedirects(RedirectConfig{LocalDevelopment: true, APIPort: 4030})
	if err != nil {
		t.Fatal("explicit local development could not resolve the paired ports")
	}
	if got, err := local.Checkout("paypal", ""); err != nil || !got.UsingFallbackOrigin ||
		got.SuccessURL != "http://localhost:3030/plan-updated?provider=paypal" || got.CancelURL != "http://localhost:3030" {
		t.Fatal("the conventional local port pair did not resolve correctly")
	}
	for _, state := range []SubscriptionStatus{Active, Trialing, PastDue, Unknown, Canceled, Expired, Paused, Pending} {
		if IsActiveStatus(state) != (state == Active || state == Trialing) {
			t.Error("entitlement gate misclassified the provider status")
		}
	}
}
