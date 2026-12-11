package capture

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"reflect"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/core/payments"
)

func captureFixture(t *testing.T, manual bool) (*Provider, *time.Time) {
	t.Helper()
	t.Setenv("NODE_ENV", "")
	t.Setenv("PAYMENTS_CAPTURE_WEBHOOK_SECRET", "")
	now := time.Date(2026, 10, 7, 12, 0, 0, 0, time.UTC)
	amount := int64(1600)
	provider, err := New(Config{ManualCheckout: manual, StrictCatalog: true, Now: func() time.Time { return now },
		Catalog: map[string]Price{
			"price_go-monthly": {ProductID: "prod_go-base", Interval: "month", Currency: "eur", UnitAmount: &amount},
			"price_go-yearly":  {ProductID: "prod_go-plus", Interval: "year", Currency: "eur", UnitAmount: &amount},
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	return provider, &now
}

func TestCaptureCheckoutSubscriptionAndRenewal(t *testing.T) {
	p, now := captureFixture(t, true)
	ctx := t.Context()
	input := payments.Checkout{PriceID: "price_go-monthly", ReferenceID: "go-user-a", IdempotencyKey: "go-checkout-001", Quantity: 2}
	checkout, err := p.CreateCheckout(ctx, input)
	if err != nil || !strings.HasPrefix(checkout.ID, "cs_capture_") || !strings.Contains(checkout.URL, "sessionId="+checkout.ID) {
		t.Fatalf("checkout URL and replay identity: %+v %v", checkout, err)
	}
	verifying := payments.Proof{Reference: checkout.ID}
	if _, err := p.VerifyPayment(ctx, verifying); !errors.Is(err, payments.ErrInvalidProof) {
		t.Fatalf("open checkout conferred access: %v", err)
	}
	again, err := p.CreateCheckout(ctx, input)
	if err != nil || again != checkout {
		t.Fatalf("retry created a second checkout: %+v %v", again, err)
	}
	input.Quantity = 1
	if _, err := p.CreateCheckout(ctx, input); !errors.Is(err, ErrInvalidState) {
		t.Fatalf("same idempotency key accepted different arguments: %v", err)
	}
	done, err := p.CompleteCheckout(checkout.ID, true)
	if err != nil || done.Status != "complete" || done.SubscriptionID == "" {
		t.Fatalf("paid checkout: %+v %v", done, err)
	}
	if _, err := p.CompleteCheckout(checkout.ID, true); !errors.Is(err, ErrInvalidState) {
		t.Fatalf("completed checkout ran twice: %v", err)
	}
	proof, err := p.VerifyPayment(ctx, verifying)
	if err != nil || !proof.ViaCheckout || proof.BuyerRef != input.ReferenceID || proof.CustomerID != done.CustomerID || proof.ExpiresAt == nil ||
		*proof.ExpiresAt != now.AddDate(0, 1, 0) || proof.ProductID != "prod_go-base" {
		t.Fatalf("verified entitlement did not carry trusted checkout identity: %+v %v", proof, err)
	}
	change := payments.SubscriptionChange{SubscriptionID: done.SubscriptionID, CustomerID: "cus_go-mismatch", PriceID: "price_go-yearly", Quantity: 2}
	if _, err := p.ChangeSubscription(ctx, change); !errors.Is(err, ErrNotFound) {
		t.Fatalf("foreign customer changed a subscription: %v", err)
	}
	change.CustomerID = done.CustomerID
	updated, err := p.ChangeSubscription(ctx, change)
	if err != nil || updated.ProductID != "prod_go-plus" || !updated.Active {
		t.Fatalf("upgraded paid account: %+v %v", updated, err)
	}
	pastDue, err := p.FailRenewal(done.SubscriptionID)
	if err != nil || pastDue.Status != payments.PastDue {
		t.Fatalf("simulated failed renewal: %+v %v", pastDue, err)
	}
	if _, err := p.VerifyPayment(ctx, verifying); !errors.Is(err, payments.ErrInvalidProof) {
		t.Fatalf("failed renewal retained entitlement: %v", err)
	}
	paid, err := p.RenewSubscription(done.SubscriptionID)
	if err != nil || paid.Status != payments.Active {
		t.Fatalf("simulated successful renewal: %+v %v", paid, err)
	}
	cancelled, err := p.ScheduleCancellation(ctx, done.SubscriptionID, done.CustomerID)
	if err != nil || !cancelled.Active || cancelled.WillRenew {
		t.Fatalf("at-period-end cancellation: %+v %v", cancelled, err)
	}
	*now = paid.PeriodEnd
	ss, err := p.Subscription(ctx, done.SubscriptionID)
	if err != nil || ss.Active || ss.Status != payments.Canceled || ss.CanceledAt == nil {
		t.Fatalf("expiration did not settle subscription: %+v %v", ss, err)
	}
	declined, err := p.CreateCheckout(ctx, payments.Checkout{ReferenceID: "go-buyer-declined", PriceID: input.PriceID})
	if err != nil {
		t.Fatal(err)
	}
	session, err := p.CompleteCheckout(declined.ID, false)
	if err != nil || session.Status != "expired" || session.SubscriptionID != "" {
		t.Fatalf("declined checkout granted a paid record: %+v %v", session, err)
	}
}

func TestCaptureSetupMethodsRefundAndSnapshots(t *testing.T) {
	p, _ := captureFixture(t, false)
	ctx := t.Context()
	id, err := p.CreateCustomer(ctx, payments.CustomerInput{IdempotencyKey: "go-customer", Metadata: map[string]string{"userId": "go-buyer"}})
	if err != nil {
		t.Fatal(err)
	}
	input := payments.SetupInput{CustomerID: id, IdempotencyKey: "go-setup", Metadata: map[string]string{"go-test": "go-content"}}
	setup, err := p.CreateSetup(ctx, input)
	if err != nil || setup.LiveMode || setup.ClientSecret == "" {
		t.Fatalf("captured setup failed or lacked its simulated credential: %v", err)
	}
	again, err := p.CreateSetup(ctx, input)
	if err != nil || again != setup {
		t.Fatalf("retried setup was not deduplicated: %v", err)
	}
	card, err := p.ConfirmSetup(setup.ID, payments.Card{})
	if err != nil || card.Last4 != "4242" || card.CustomerID != id || card.ExpMonth != 12 || card.Brand != "visa" {
		t.Fatalf("synthetic card confirmation: %+v %v", card, err)
	}
	if err := p.DetachCard(ctx, card.ID); err != nil {
		t.Fatal(err)
	}
	current, err := p.Card(ctx, card.ID)
	if err != nil || current.CustomerID != "" || current.Last4 != card.Last4 {
		t.Fatalf("detaching a card changed the wrong fields: %+v %v", current, err)
	}
	portal, err := p.Portal(ctx, id, "/billing")
	if err != nil || !strings.HasSuffix(portal.URL, "/billing") {
		t.Fatalf("portal redirect: %+v %v", portal, err)
	}
	checkout, err := p.CreateCheckout(ctx, payments.Checkout{ReferenceID: "go-buyer", CustomerID: id, PriceID: "price_go-monthly", Quantity: 3})
	if err != nil {
		t.Fatal(err)
	}
	verified, err := p.VerifyPayment(ctx, payments.Proof{Reference: checkout.ID})
	if err != nil {
		t.Fatal(err)
	}
	refund, err := p.Refund(RefundInput{SubscriptionID: verified.TransactionID, Reason: "go-refund"})
	if err != nil || refund.Amount == nil || *refund.Amount != 4800 || refund.Currency != "eur" || !refund.CanceledSubscription {
		t.Fatalf("capture did not record trusted refund: %+v %v", refund, err)
	}
	snapshot := p.Snapshot()
	*snapshot.Refunds[0].Amount = 1
	snapshot.Setups[0].Metadata["go-test"] = "go-mutated"
	reloaded := p.Snapshot()
	if *reloaded.Refunds[0].Amount != 4800 || reloaded.Setups[0].Metadata["go-test"] != "go-content" {
		t.Fatal("a snapshot mutated the underlying ledger")
	}
	p.Clear()
	if !reflect.DeepEqual(p.Snapshot(), Snapshot{}) {
		t.Fatal("clear left records in the capture ledger")
	}
}

func TestCaptureUserSubscriptionAndPortal(t *testing.T) {
	p, clock := captureFixture(t, true)
	ctx := t.Context()
	buyer := UserSubscriptionUpdate{UserID: "go-capture-buyer", NewProductID: "price_go-monthly"}
	if portal, err := p.CreateUserPortal(ctx, buyer.UserID, ""); err != nil || portal != nil {
		t.Fatal("looking up a portal created a customer")
	}
	first, err := p.UpdateUserSubscription(ctx, buyer)
	if err != nil || first.Updated || first.Subscription != nil || first.CheckoutURL == "" {
		t.Fatalf("new buyer did not receive a checkout: %+v, %v", first, err)
	}
	var wg sync.WaitGroup
	for range 12 {
		wg.Go(func() {
			retry, err := p.UpdateUserSubscription(ctx, buyer)
			if err != nil || retry != first {
				t.Error("a concurrent retry did not reuse the checkout")
			}
		})
	}
	wg.Wait()
	if count := len(p.Snapshot().Checkouts); count != 1 {
		t.Fatalf("concurrent retries created %d checkouts", count)
	}
	*clock = clock.Add(5 * time.Minute)
	second, err := p.UpdateUserSubscription(ctx, buyer)
	if err != nil || second.CheckoutURL == "" || second.CheckoutURL == first.CheckoutURL {
		t.Fatal("checkout session was reused beyond its retry window")
	}
	sessions := p.Snapshot().Checkouts
	paid, err := p.CompleteCheckout(sessions[1].ID, true)
	if err != nil {
		t.Fatal(err)
	}
	buyer.NewProductID = "price_go-yearly"
	changed, err := p.UpdateUserSubscription(ctx, buyer)
	if err != nil || !changed.Updated || changed.CheckoutURL != "" || changed.Subscription == nil || !changed.Subscription.AutoRenews {
		t.Fatalf("paid account did not keep its subscription: %+v, %v", changed, err)
	}
	if own, err := p.CreateUserPortal(ctx, buyer.UserID, ""); err != nil || own == nil || own.URL == "" {
		t.Fatal("existing buyer could not open the portal")
	}
	if foreign, err := p.CreateUserPortal(ctx, "go-capture-other", ""); err != nil || foreign != nil {
		t.Fatal("a foreign user could open a portal")
	}
	if canceled, err := p.CancelUserSubscription(ctx, "go-capture-other"); err != nil || canceled {
		t.Fatal("a foreign user scheduled a cancellation")
	}
	if _, err := p.FailRenewal(paid.SubscriptionID); err != nil {
		t.Fatal(err)
	}
	if unusable, err := p.UpdateUserSubscription(ctx, buyer); err != nil || unusable != (UserSubscriptionResult{}) {
		t.Fatal("a delinquent subscription could change plan or start an extra checkout")
	}
	if canceled, err := p.CancelUserSubscription(ctx, buyer.UserID); err != nil || !canceled {
		t.Fatal("buyer could not schedule cancellation")
	}
	if snapshot := p.Snapshot(); len(snapshot.Checkouts) != 2 || len(snapshot.Subscriptions) != 1 || !snapshot.Subscriptions[0].CancelAtPeriodEnd {
		t.Fatal("user operations mutated unrelated billing state")
	}
}

func TestCaptureIsolatedConcurrentCheckout(t *testing.T) {
	p, _ := captureFixture(t, false)
	input := payments.Checkout{PriceID: "price_go-monthly", ReferenceID: "go-concurrent", IdempotencyKey: "go-parallel"}
	var work sync.WaitGroup
	for range 12 {
		work.Go(func() {
			receipt, err := p.CreateCheckout(context.Background(), input)
			if err != nil || receipt.ID != "cs_capture_000001" {
				t.Errorf("concurrent checkout: %v", err)
			}
		})
	}
	work.Wait()
	snapshot := p.Snapshot()
	isolated, err := New(Config{})
	if err != nil {
		t.Fatal(err)
	}
	if len(snapshot.Checkouts) != 1 || len(snapshot.Subscriptions) != 1 ||
		len(snapshot.Customers) != 1 || len(isolated.Snapshot().Checkouts) != 0 {
		t.Fatalf("capture ledger did not deduplicate or isolate requests")
	}
}

func TestCaptureSignedNotificationBoundaries(t *testing.T) {
	p, now := captureFixture(t, false)
	ctx := t.Context()
	checkout, err := p.CreateCheckout(ctx, payments.Checkout{PriceID: "price_go-monthly", ReferenceID: "go-user"})
	if err != nil {
		t.Fatal(err)
	}
	proof, err := p.VerifyPayment(ctx, payments.Proof{Reference: checkout.ID})
	if err != nil {
		t.Fatal(err)
	}
	for _, reference := range []string{checkout.ID, proof.TransactionID} {
		if _, err := p.VerifyPayment(ctx, payments.Proof{Reference: reference, BuyerRef: "go-unrelated-buyer"}); !errors.Is(err, payments.ErrInvalidProof) {
			t.Fatal("an unrelated authenticated buyer could verify the captured payment")
		}
		if _, err := p.VerifyPayment(ctx, payments.Proof{Reference: reference, BuyerRef: "go-user"}); err != nil {
			t.Fatal("the authenticated buyer could not verify the captured payment")
		}
	}
	event, err := p.BuildWebhookRequest(BuildWebhook{SubscriptionID: proof.TransactionID, Type: "customer.subscription.updated"})
	if err != nil || !strings.HasPrefix(event.ID, "go-evt_") || event.Headers.Get("Content-Type") != "application/json" {
		t.Fatalf("signed fixture: %v", err)
	}
	signature := event.Headers.Get(SignatureHeader)
	alert, err := p.VerifyNotification(ctx, http.Header{"sTrIpE-sIgNaTuRe": {signature}}, event.Body, *now)
	if err != nil || alert.ID != event.ID || alert.TransactionID != proof.TransactionID || alert.CustomerID != proof.CustomerID ||
		alert.ProductID != proof.ProductID || alert.PriceID != proof.PriceID || !alert.AutoRenews || alert.ExpiresAt == nil ||
		!alert.ExpiresAt.Equal(*proof.ExpiresAt) || alert.Status != payments.Active {
		t.Fatalf("verified normalized notification: %+v %v", alert, err)
	}
	mutated := append(append([]byte(nil), event.Body...), ' ')
	duplicate := http.Header{"Stripe-Signature": {signature}, "stripe-signature": {signature}}
	for _, failed := range []struct {
		header http.Header
		body   []byte
		at     time.Time
	}{{event.Headers, mutated, *now}, {event.Headers, event.Body, now.Add(6 * time.Minute)}, {nil, event.Body, *now}, {duplicate, event.Body, *now}} {
		if _, err := p.VerifyNotification(ctx, failed.header, failed.body, failed.at); !errors.Is(err, payments.ErrInvalidSignature) {
			t.Fatalf("forged, stale or unsigned test webhook accepted: %v", err)
		}
	}
	if len(p.Snapshot().Deliveries) != 5 {
		t.Fatal("capture did not record all webhook attempts")
	}
	redirects, err := payments.NewRedirects(payments.RedirectConfig{AppOrigin: "https://go-app.example.test"})
	if err != nil {
		t.Fatal(err)
	}
	production := Config{Production: true, Redirects: redirects, WebhookSecret: "go-production-signing-fixture"}
	if provider, err := New(production); provider != nil || !errors.Is(err, payments.ErrProviderConfig) {
		t.Fatal("the simulated payments provider started with explicit production configuration")
	}
	t.Setenv("NODE_ENV", "production")
	production.Production = false
	if provider, err := New(production); provider != nil || !errors.Is(err, payments.ErrProviderConfig) {
		t.Fatal("the simulated payments provider started under the production runtime environment")
	}
}

func TestCapturePortableWebhookHelpersAndTaggedErrors(t *testing.T) {
	provider, now := captureFixture(t, false)
	const example = "go-test-only-signing-value"
	testError := fmt.Errorf("hosted checkout: %w", ErrUnsupported)
	var tagged interface {
		StatusCode() int
		ErrorKey() string
	}
	if !errors.As(testError, &tagged) || tagged.StatusCode() != http.StatusNotImplemented ||
		tagged.ErrorKey() != "payments.capture.unsupported" || !IsCaptureError(testError, tagged.ErrorKey()) ||
		IsCaptureError(testError, "payments.capture.notFound") || IsCaptureError(nil, "") {
		t.Fatal("the wrapped unsupported-flow error lost its public status and key")
	}
	if _, err := provider.VerifyPayment(t.Context(), payments.Proof{Receipt: example}); !errors.Is(err, ErrUnsupported) {
		t.Fatal("a hosted capture fixture accepted a native store proof")
	}
	operations := provider.Snapshot().Operations
	if len(operations) != 1 || operations[0].Outcome != "refused" || operations[0].Reference != "" {
		t.Fatal("the simulator did not record a refusal without the native receipt")
	}
	for _, value := range []any{Config{WebhookSecret: example}, BuildWebhook{Secret: example}} {
		raw, err := json.Marshal(value)
		if err != nil || strings.Contains(string(raw), example) || strings.Contains(fmt.Sprintf("%v %#v", value, value), example) {
			t.Fatal("capture configuration exposed the signing credential")
		}
	}
	raw := []byte(`{"id":"go-webhook"}`)
	valid := SignWebhookPayload(raw, example, *now)
	if !VerifyWebhookSignature(raw, valid, example, *now, 0) ||
		VerifyWebhookSignature(raw, valid, example, now.Add(6*time.Minute), 0) ||
		VerifyWebhookSignature(raw, valid, example, now.Add(-6*time.Minute), 0) ||
		VerifyWebhookSignature(raw, valid, example, *now, -time.Second) {
		t.Fatal("the signature helper did not enforce the selected replay window")
	}
	data := []byte(`{"id":"sub_capture_123","customer":"cus_capture_123","status":"trialing","current_period_end":1800000000,"items":{"data":[{"price":{"product":"prod_go-fixture","id":"price_go-fixture"},"current_period_end":1800000001}]}}`)
	event, err := ParseWebhookEvent(payments.Webhook{Type: "customer.subscription.trial_will_end", Data: data})
	if err != nil || event.Type != "trial_ending" || event.Subscription == nil {
		t.Fatalf("trial event = %+v, %v", event, err)
	}
	if got := event.Subscription; !got.IsActive || !got.AutoRenews || got.Status != payments.Trialing ||
		got.CustomerID != "cus_capture_123" || got.ProductID != "prod_go-fixture" || got.PriceID != "price_go-fixture" ||
		got.ExpiresAt != "2027-01-15T08:00:01.000Z" {
		t.Fatalf("portable subscription = %+v", got)
	}
	other, err := ParseWebhookEvent(payments.Webhook{Type: "invoice.payment_failed", Data: data})
	if err != nil || other.Type != "invoice.payment_failed" || other.Subscription != nil {
		t.Fatal("an unrelated event was treated as a subscription update")
	}
}

func TestCaptureHandleWebhookEventAndDelinquentChange(t *testing.T) {
	p, now := captureFixture(t, false)
	ctx := t.Context()
	session, err := p.CreateCheckout(ctx, payments.Checkout{PriceID: "price_go-monthly", ReferenceID: "go-buyer-delinquent"})
	if err != nil {
		t.Fatal(err)
	}
	verified, err := p.VerifyPayment(ctx, payments.Proof{Reference: session.ID})
	if err != nil {
		t.Fatal(err)
	}
	if verified.Data["customerId"] != verified.CustomerID || verified.Data["subscriptionId"] != verified.TransactionID || verified.Data["viaCheckoutSession"] != true {
		t.Fatalf("VerifyPayment did not populate trusted Data metadata: %+v", verified.Data)
	}

	// Build and verify both subscription and non-subscription webhook events via HandleWebhookEvent.
	checkoutEvt, err := p.BuildWebhookRequest(BuildWebhook{CheckoutSessionID: session.ID, Type: "checkout.session.completed"})
	if err != nil {
		t.Fatal(err)
	}
	handledCheckout, err := p.HandleWebhookEvent(ctx, checkoutEvt.Headers, checkoutEvt.Body, *now)
	if err != nil || handledCheckout.Type != "checkout.session.completed" || handledCheckout.Subscription != nil {
		t.Fatalf("HandleWebhookEvent failed on checkout event: %+v %v", handledCheckout, err)
	}
	trialEvt, err := p.BuildWebhookRequest(BuildWebhook{SubscriptionID: verified.TransactionID, Type: "customer.subscription.trial_will_end"})
	if err != nil {
		t.Fatal(err)
	}
	handledTrial, err := p.HandleWebhookEvent(ctx, trialEvt.Headers, trialEvt.Body, *now)
	if err != nil || handledTrial.Type != "trial_ending" || handledTrial.Subscription == nil || handledTrial.Subscription.CustomerID != verified.CustomerID {
		t.Fatalf("HandleWebhookEvent failed on trial_will_end: %+v %v", handledTrial, err)
	}

	// Verify snapshot records RawBody/Signature on WebhookEvents and deep-copied Result on Deliveries.
	snap := p.Snapshot()
	if len(snap.WebhookEvents) != 2 || snap.WebhookEvents[0].RawBody == "" || snap.WebhookEvents[0].Signature == "" {
		t.Fatalf("WebhookEvents missing raw body or signature: %+v", snap.WebhookEvents)
	}
	if len(snap.Deliveries) != 2 || snap.Deliveries[1].Result == nil || snap.Deliveries[1].Result.Subscription == nil {
		t.Fatalf("Deliveries missing parsed result: %+v", snap.Deliveries)
	}
	snap.Deliveries[1].Result.Subscription.CustomerID = "mutated"
	if p.Snapshot().Deliveries[1].Result.Subscription.CustomerID == "mutated" {
		t.Fatal("mutating Delivery.Result in snapshot mutated the underlying ledger")
	}

	// Delinquent (past_due) subscription returns ErrInvalidState, NOT ErrSubscriptionEnded, so callers do not start a second checkout.
	if _, err := p.FailRenewal(verified.TransactionID); err != nil {
		t.Fatal(err)
	}
	_, err = p.ChangeSubscription(ctx, payments.SubscriptionChange{
		SubscriptionID: verified.TransactionID, CustomerID: verified.CustomerID, PriceID: "price_go-yearly",
	})
	if !errors.Is(err, ErrInvalidState) || errors.Is(err, payments.ErrSubscriptionEnded) {
		t.Fatalf("expected ErrInvalidState (not ErrSubscriptionEnded) for past_due ChangeSubscription, got %v", err)
	}

	// Canceled subscription returns ErrSubscriptionEnded so callers may start a new checkout.
	if _, err := p.Refund(RefundInput{SubscriptionID: verified.TransactionID}); err != nil {
		t.Fatal(err)
	}
	_, err = p.ChangeSubscription(ctx, payments.SubscriptionChange{
		SubscriptionID: verified.TransactionID, CustomerID: verified.CustomerID, PriceID: "price_go-yearly",
	})
	if !errors.Is(err, payments.ErrSubscriptionEnded) {
		t.Fatalf("expected ErrSubscriptionEnded for canceled ChangeSubscription, got %v", err)
	}
}
