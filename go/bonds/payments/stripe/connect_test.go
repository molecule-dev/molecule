package stripe

import (
	"context"
	"crypto/rand"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"strconv"
	"strings"
	"testing"
	"time"
)

func TestStripeConnectProtocol(t *testing.T) {
	type expectation struct {
		method, account, retry, response string
		form                             map[string]string
	}
	expected := map[string]expectation{
		"/v1/accounts": {http.MethodPost, "", "go-account-create", `{"id":"acct_go_console","type":"express"}`, map[string]string{
			"type": "express", "country": "US", "email": "go-account@example.invalid", "business_profile[name]": "go-seller",
			"business_profile[url]": "https://example.invalid/go-shop", "business_profile[mcc]": "5812", "metadata[go-run]": "go-connect-fixture",
		}},
		"/v1/accounts/acct_go_console": {http.MethodGet, "", "", `{"id":"acct_go_console","type":"express","charges_enabled":true,"requirements":{"currently_due":["individual.verification.document"]}}`, nil},
		"/v1/account_links": {http.MethodPost, "", "go-account-link", `{"url":"https://connect.stripe.com/setup/go-fixture","expires_at":1797000000}`, map[string]string{
			"account": "acct_go_console", "return_url": "https://example.invalid/go-return", "refresh_url": "https://example.invalid/go-refresh", "type": "account_onboarding",
		}},
		"/v1/transfers": {http.MethodPost, "", "go-platform-transfer", `{"id":"tr_go_transfer","amount":450,"currency":"usd","destination":{"id":"acct_go_console"},"transfer_group":"go-scope"}`, map[string]string{
			"amount": "450", "currency": "usd", "destination": "acct_go_console", "source_transaction": "ch_go_charge", "transfer_group": "go-scope", "metadata[go-run]": "go-connect-fixture",
		}},
		"/v1/payouts": {http.MethodPost, "acct_go_console", "go-connected-payout", `{"id":"po_go_payout","amount":250,"currency":"usd","status":"pending","arrival_date":1797000000}`, map[string]string{
			"amount": "250", "currency": "usd", "method": "standard", "metadata[go-run]": "go-connect-fixture",
		}},
	}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		fixture, ok := expected[r.URL.Path]
		if !ok || r.Method != fixture.method || r.Header.Get("Stripe-Account") != fixture.account || r.Header.Get("Idempotency-Key") != fixture.retry || r.Header.Get("Authorization") != "Bearer go-connect-test" {
			t.Error("Stripe Connect request did not use its expected endpoint, method and scope")
			http.Error(w, "invalid fixture request", http.StatusBadRequest)
			return
		}
		if err := r.ParseForm(); err != nil {
			t.Error("could not parse Stripe Connect form")
		}
		for key, value := range fixture.form {
			if r.Form.Get(key) != value {
				t.Errorf("Stripe Connect request omitted or changed the %s form field", key)
			}
		}
		_, _ = fmt.Fprint(w, fixture.response)
	}))
	defer server.Close()
	provider, err := New(Config{APIKey: "go-connect-test", BaseURL: server.URL})
	if err != nil {
		t.Fatal(err)
	}
	ctx := t.Context()
	metadata := map[string]string{"go-run": "go-connect-fixture"}
	account, err := provider.CreateConnectedAccount(ctx, ConnectedAccountInput{Type: ExpressAccount, Country: "us", Email: "go-account@example.invalid",
		Profile: &BusinessProfile{Name: "go-seller", URL: "https://example.invalid/go-shop", MCC: "5812"}, Metadata: metadata, IdempotencyKey: "go-account-create"})
	if err != nil || account != "acct_go_console" {
		t.Fatal("connected account ID did not match Stripe")
	}
	status, err := provider.GetAccountStatus(ctx, account)
	if err != nil || !status.ChargesEnabled || status.PayoutsEnabled || status.RequirementsCurrent || len(status.CurrentlyDue) != 1 || status.Type != ExpressAccount {
		t.Fatal("connected account readiness was not normalized")
	}
	link, err := provider.CreateAccountLink(ctx, AccountLinkInput{AccountID: account, ReturnURL: "https://example.invalid/go-return", RefreshURL: "https://example.invalid/go-refresh",
		Type: AccountOnboarding, IdempotencyKey: "go-account-link"})
	if err != nil || link.ExpiresAt != 1797000000 || link.URL == "" || strings.Contains(fmt.Sprintf("%+v %#v", link, link), link.URL) {
		t.Fatal("Stripe onboarding URL and expiration were not returned safely")
	}
	transfer, err := provider.CreateTransfer(ctx, TransferInput{Amount: 450, Currency: "USD", Destination: account, SourceTransaction: "ch_go_charge", Group: "go-scope",
		Metadata: metadata, IdempotencyKey: "go-platform-transfer"})
	if err != nil || transfer.ID != "tr_go_transfer" || transfer.TransferGroup != "go-scope" || transfer.Destination != account {
		t.Fatal("Stripe transfer scope or normalized response was lost")
	}
	payout, err := provider.CreatePayout(ctx, PayoutInput{AccountID: account, Amount: 250, Currency: "usd", Method: "standard", Metadata: metadata, IdempotencyKey: "go-connected-payout"})
	if err != nil || payout.ID != "po_go_payout" || payout.Status != "pending" || payout.ArrivalDate != 1797000000 {
		t.Fatal("Stripe payout scope or normalized response was lost")
	}
	if _, err := provider.CreateTransfer(ctx, TransferInput{Amount: 450, Currency: "usd", Destination: account}); err == nil {
		t.Fatal("a transfer could send funds without an idempotency key")
	}
	if _, err := provider.CreatePayout(ctx, PayoutInput{Amount: 250, Currency: "usd", AccountID: "acct_", IdempotencyKey: "go-payout-denied"}); err == nil {
		t.Fatal("a payout accepted a missing connected account identifier")
	}
}

func TestStripeConnectWebhookBindsSignedAccountScope(t *testing.T) {
	const secret = "go-stripe-connect-fixture"
	t.Setenv("STRIPE_CONNECT_WEBHOOK_SECRET", "")
	provider, err := New(Config{WebhookSecret: secret})
	if err != nil {
		t.Fatal(err)
	}
	now := time.Now()
	for _, item := range []struct{ kind, scope, resource, category string }{
		{"account.updated", "acct_go_console", "acct_go_console", "account.updated"},
		{"payout.created", "acct_go_console", "po_go_payout", "payout.created"},
		{"transfer.created", "acct_go_console", "tr_go_transfer", "transfer.created"},
		{"application_fee.refunded", "acct_go_console", "fee_go_fixture", "application_fee.refunded"},
		{"go.unrecognized", "acct_go_console", "go_fixture", "unknown"},
	} {
		payload := []byte(fmt.Sprintf(`{"id":"evt_go_connect","type":%q,"account":%q,"data":{"object":{"id":%q,"metadata":{"go-run":"go-connect"}}}}`, item.kind, item.scope, item.resource))
		headers := make(http.Header)
		headers.Set("Stripe-Signature", signFixture(payload, secret, strconv.FormatInt(now.Unix(), 10)))
		headers.Set("Stripe-Account", item.scope)
		event, err := provider.VerifyConnectWebhook(headers, payload, now)
		if err != nil || event.ID != "evt_go_connect" || event.Type != item.category || event.RawType != item.kind || event.AccountID != item.scope || event.ResourceID != item.resource {
			t.Fatal("Stripe Connect event lost its signed account or normalized event identity")
		}
		headers.Set("Stripe-Account", "acct_go_unrelated")
		if _, err := provider.VerifyConnectWebhook(headers, payload, now); err == nil {
			t.Fatal("a webhook account header could change the signed scope")
		}
	}
}

func TestStripeConnectWebhookSeparatesEndpointCredentials(t *testing.T) {
	const standard = "go-stripe-standard-webhook"
	const connect = "go-stripe-connect-webhook"
	t.Setenv("STRIPE_CONNECT_WEBHOOK_SECRET", connect)
	provider, err := New(Config{WebhookSecret: standard})
	if err != nil {
		t.Fatal(err)
	}
	const body = `{"id":"evt_go_connect","type":"payout.created","account":"acct_go_demo","data":{"object":{"id":"po_go_payment"}}}`
	payload := []byte(body)
	now := time.Now()
	epoch := strconv.FormatInt(now.Unix(), 10)
	connectSignature := signFixture(payload, connect, epoch)
	standardSignature := signFixture(payload, standard, epoch)
	headers := http.Header{"sTrIpE-sIgNaTuRe": {connectSignature}, "stripe-account": {"acct_go_demo"}}
	if event, err := provider.VerifyConnectWebhook(headers, payload, now); err != nil || event.AccountID != "acct_go_demo" {
		t.Fatal("the Connect endpoint did not accept its own secret and case-insensitive headers")
	}
	if _, err := provider.VerifyWebhook(payload, connectSignature, now); err == nil {
		t.Fatal("a Connect signature was accepted on the standard endpoint")
	}
	if _, err := provider.VerifyWebhook(payload, standardSignature, now); err != nil {
		t.Fatal("the standard endpoint stopped accepting its own secret")
	}
	headers["sTrIpE-sIgNaTuRe"] = []string{standardSignature}
	if _, err := provider.VerifyConnectWebhook(headers, payload, now); err == nil {
		t.Fatal("a standard signature was accepted on the configured Connect endpoint")
	}
	headers["Stripe-Signature"] = []string{connectSignature}
	if _, err := provider.VerifyConnectWebhook(headers, payload, now); err == nil {
		t.Fatal("the Connect endpoint accepted duplicate signature headers with different casing")
	}
}

func TestStripeConnectSandboxOnboarding(t *testing.T) {
	if os.Getenv("MOLECULE_TEST_STRIPE_CONNECT") != "1" {
		t.Skip("requires an isolated Stripe Connect sandbox")
	}
	key := os.Getenv("STRIPE_SECRET_KEY")
	if !strings.HasPrefix(key, "sk_test_") && !strings.HasPrefix(key, "rk_test_") {
		t.Skip("configured Stripe key is outside test mode")
	}
	ctx, cancel := context.WithTimeout(t.Context(), 35*time.Second)
	defer cancel()
	provider, err := New(Config{APIKey: key})
	if err != nil {
		t.Fatal("could not initialize Stripe Connect test mode")
	}
	label := "go-connect-" + strings.ToLower(rand.Text())
	account, err := provider.CreateConnectedAccount(ctx, ConnectedAccountInput{Type: ExpressAccount, Country: "US",
		Metadata: map[string]string{"go-run": label}, IdempotencyKey: label + "-account"})
	if err != nil {
		t.Fatalf("sandbox connected account creation failed (%s)", classified(err))
	}
	t.Cleanup(func() {
		cleanup, cancel := context.WithTimeout(context.Background(), 15*time.Second)
		defer cancel()
		if result, err := provider.send(cleanup, http.MethodDelete, "/v1/accounts/"+account, "", nil); err != nil || result.ID != account {
			t.Error("isolated sandbox connected account cleanup failed")
		}
	})
	status, err := provider.GetAccountStatus(ctx, account)
	if err != nil || status.ID != account || status.CurrentlyDue == nil {
		t.Fatalf("sandbox connected account status lookup failed (%s)", classified(err))
	}
	link, err := provider.CreateAccountLink(ctx, AccountLinkInput{AccountID: account, Type: AccountOnboarding, IdempotencyKey: label + "-link",
		ReturnURL: "https://example.com/" + label + "/return", RefreshURL: "https://example.com/" + label + "/refresh"})
	if err != nil {
		t.Fatalf("sandbox connected account onboarding link failed (%s)", classified(err))
	}
	location, err := url.Parse(link.URL)
	if err != nil || location.Scheme != "https" || !strings.HasSuffix(location.Hostname(), ".stripe.com") || link.ExpiresAt <= time.Now().Unix() {
		t.Fatal("sandbox onboarding URL did not identify an unexpired Stripe-hosted link")
	}
}
