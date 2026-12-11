package revenuecat

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/json"
	"net/http"
	"strings"
	"time"

	"github.com/molecule-dev/molecule/go/core/payments"
	"github.com/molecule-dev/molecule/go/internal/stripewire"
)

const SignatureHeader = "X-Revenuecat-Webhook-Signature"

var _ payments.NotificationVerifier = (*Provider)(nil)

type Event struct {
	ID                  string   `json:"id"`
	Type                string   `json:"type"`
	AppUserID           string   `json:"app_user_id"`
	OriginalUserID      string   `json:"original_app_user_id"`
	ProductID           string   `json:"product_id"`
	Entitlements        []string `json:"entitlement_ids"`
	CancelReason        string   `json:"cancel_reason"`
	Environment         string   `json:"environment"`
	PeriodType          string   `json:"period_type"`
	TransactionID       string   `json:"transaction_id"`
	OriginalTransaction string   `json:"original_transaction_id"`
	ExpirationMillis    *int64   `json:"expiration_at_ms"`
	TimestampMillis     int64    `json:"event_timestamp_ms"`
	PurchasedMillis     int64    `json:"purchased_at_ms"`
}

func EventType(event Event) string {
	switch event.Type {
	case "INITIAL_PURCHASE", "NON_RENEWING_PURCHASE":
		return "created"
	case "RENEWAL", "UNCANCELLATION", "PRODUCT_CHANGE", "SUBSCRIPTION_EXTENDED", "REFUND_REVERSED", "TEMPORARY_ENTITLEMENT_GRANT":
		return "renewed"
	case "CANCELLATION":
		if event.CancelReason == "CUSTOMER_SUPPORT" {
			return "refund"
		}
		return "unsubscribed"
	case "EXPIRATION":
		return "expired"
	case "SUBSCRIPTION_PAUSED":
		return "paused"
	case "BILLING_ISSUE":
		return "billing_issue"
	default:
		return strings.ToLower(event.Type)
	}
}

func EventStatus(event Event, now time.Time) payments.SubscriptionStatus {
	switch kind := EventType(event); kind {
	case "refund":
		return payments.Canceled
	case "expired":
		return payments.Expired
	case "paused":
		return payments.Paused
	case "billing_issue":
		return payments.PastDue
	}
	if event.ExpirationMillis != nil && *event.ExpirationMillis <= now.UnixMilli() {
		return payments.Expired
	}
	if strings.EqualFold(event.PeriodType, "trial") {
		return payments.Trialing
	}
	return payments.Active
}

func singleHeader(headers http.Header, key string) string {
	var value string
	for name, values := range headers {
		if !strings.EqualFold(name, key) {
			continue
		}
		if len(values) != 1 || value != "" {
			return ""
		}
		value = values[0]
	}
	return value
}

func matchesAuthorization(actual, expected string) bool {
	if actual == "" || expected == "" || len(actual) > 8192 {
		return false
	}
	given, want := sha256.Sum256([]byte(actual)), sha256.Sum256([]byte(expected))
	return hmac.Equal(given[:], want[:])
}

func (p *Provider) VerifyNotification(ctx context.Context, headers http.Header, raw []byte, now time.Time) (payments.Notification, error) {
	if err := ctx.Err(); err != nil {
		return payments.Notification{}, err
	}
	if p.webhookAuthorization == "" && p.webhookSecret == "" {
		return payments.Notification{}, missingConfiguration(webhookAuthorizationEnv, "RevenueCat webhook authentication")
	}
	if len(raw) == 0 || len(raw) > 2<<20 {
		return payments.Notification{}, payments.ErrInvalidSignature
	}
	if now.IsZero() {
		now = p.now()
	}
	if p.webhookAuthorization != "" && !matchesAuthorization(singleHeader(headers, "Authorization"), p.webhookAuthorization) {
		return payments.Notification{}, payments.ErrInvalidSignature
	}
	if p.webhookSecret != "" && !stripewire.VerifySignature(raw, singleHeader(headers, SignatureHeader), p.webhookSecret, now, p.tolerance) {
		return payments.Notification{}, payments.ErrInvalidSignature
	}
	var envelope struct{ Event Event }
	if json.Unmarshal(raw, &envelope) != nil || envelope.Event.Type == "" {
		return payments.Notification{}, payments.ErrInvalidSignature
	}
	event := envelope.Event
	if strings.EqualFold(event.Environment, "sandbox") && !p.allowSandbox {
		return payments.Notification{}, nil
	}
	var renews, revoked bool
	switch event.Type {
	case "INITIAL_PURCHASE", "RENEWAL", "UNCANCELLATION", "PRODUCT_CHANGE", "SUBSCRIPTION_EXTENDED", "REFUND_REVERSED":
		renews = true
	case "CANCELLATION":
		revoked = event.CancelReason == "CUSTOMER_SUPPORT"
	case "EXPIRATION":
		revoked = true
	case "BILLING_ISSUE", "SUBSCRIPTION_PAUSED", "TEMPORARY_ENTITLEMENT_GRANT", "NON_RENEWING_PURCHASE":
	default:
		return payments.Notification{}, nil
	}
	customerID := event.OriginalUserID
	if customerID == "" {
		customerID = event.AppUserID
	}
	transaction := event.OriginalTransaction
	if transaction == "" {
		transaction = event.TransactionID
	}
	if !validID(event.ID) || !validID(transaction) || !validID(customerID) {
		return payments.Notification{}, nil
	}
	occurred := event.TimestampMillis
	if occurred == 0 {
		occurred = event.PurchasedMillis
	}
	if occurred <= 0 || occurred > now.Add(p.tolerance).UnixMilli() {
		return payments.Notification{}, payments.ErrInvalidSignature
	}
	notice := payments.Notification{
		ID: event.ID, TransactionID: transaction, CustomerID: customerID, ProductID: event.ProductID,
		OccurredAt: time.UnixMilli(occurred).UTC(), Status: EventStatus(event, now), AutoRenews: renews, Revoked: revoked,
	}
	if len(event.Entitlements) > 0 {
		notice.PriceID = event.Entitlements[0]
	}
	if event.ExpirationMillis != nil {
		expires := time.UnixMilli(*event.ExpirationMillis).UTC()
		notice.ExpiresAt = &expires
	}
	return notice, nil
}
