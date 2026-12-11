package revenuecat

import (
	"context"
	"encoding/json"
	"net/http"
	"strings"
	"time"

	"github.com/molecule-dev/molecule/go/core/payments"
)

const SignatureHeader = "X-Revenuecat-Webhook-Signature"

var _ payments.NotificationVerifier = (*Provider)(nil)

type Event struct {
	ID                  string   `json:"id"`
	Type                string   `json:"type"`
	AppUserID           string   `json:"app_user_id"`
	OriginalUserID      string   `json:"original_app_user_id,omitempty"`
	Aliases             []string `json:"aliases,omitempty"`
	ProductID           string   `json:"product_id"`
	Entitlements        []string `json:"entitlement_ids"`
	CancelReason        string   `json:"cancel_reason"`
	Environment         string   `json:"environment"`
	PeriodType          string   `json:"period_type"`
	TransactionID       string   `json:"transaction_id"`
	OriginalTransaction string   `json:"original_transaction_id"`
	ExpirationMillis    *int64   `json:"expiration_at_ms"`
	ExpirationReason    string   `json:"expiration_reason,omitempty"`
	Store               string   `json:"store,omitempty"`
	TimestampMillis     int64    `json:"event_timestamp_ms"`
	PurchasedMillis     int64    `json:"purchased_at_ms"`
}

type WebhookEnvelope struct {
	APIVersion string `json:"api_version,omitempty"`
	Event      Event  `json:"event"`
}

type WebhookEvent struct {
	Type         string               `json:"type"`
	Subscription *WebhookSubscription `json:"subscription,omitempty"`
}

type WebhookSubscription struct {
	CustomerID string                      `json:"customerId,omitempty"`
	ProductID  string                      `json:"productId,omitempty"`
	PriceID    string                      `json:"priceId,omitempty"`
	ExpiresAt  *time.Time                  `json:"expiresAt,omitempty"`
	AutoRenews bool                        `json:"autoRenews"`
	Status     payments.SubscriptionStatus `json:"status"`
	IsActive   bool                        `json:"isActive"`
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

// ParseWebhook normalizes an already authenticated event. AuthenticateWebhook
// or VerifyNotification must verify the original body before it is decoded.
func ParseWebhook(body WebhookEnvelope, now time.Time, allowSandbox bool) *WebhookEvent {
	event := body.Event
	if event.Type == "" {
		return nil
	}
	if event.Type == "TEST" {
		return &WebhookEvent{Type: "test"}
	}
	if strings.EqualFold(event.Environment, "sandbox") && !allowSandbox {
		return nil
	}
	result := &WebhookEvent{Type: EventType(event)}
	switch event.Type {
	case "TRANSFER", "INVOICE_ISSUANCE", "SUBSCRIBER_ALIAS", "EXPERIMENT_ENROLLMENT", "VIRTUAL_CURRENCY_TRANSACTION":
		return result
	}
	customerID := event.OriginalUserID
	if customerID == "" {
		customerID = event.AppUserID
	}
	status := EventStatus(event, now)
	subscription := &WebhookSubscription{CustomerID: customerID, ProductID: event.ProductID, Status: status,
		AutoRenews: true, IsActive: payments.IsActiveStatus(status)}
	switch event.Type {
	case "NON_RENEWING_PURCHASE", "CANCELLATION", "EXPIRATION", "SUBSCRIPTION_PAUSED", "BILLING_ISSUE", "TEMPORARY_ENTITLEMENT_GRANT":
		subscription.AutoRenews = false
	}
	if len(event.Entitlements) != 0 {
		subscription.PriceID = event.Entitlements[0]
	}
	if event.ExpirationMillis != nil {
		value := time.UnixMilli(*event.ExpirationMillis).UTC()
		subscription.ExpiresAt = &value
	}
	result.Subscription = subscription
	return result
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

// AuthenticateWebhook checks every configured credential against the original body.
func (p *Provider) AuthenticateWebhook(ctx context.Context, headers http.Header, raw []byte, now time.Time) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	if p.webhookAuthorization == "" && p.webhookSecret == "" {
		return missingConfiguration(webhookAuthorizationEnv, "RevenueCat webhook authentication")
	}
	if len(raw) == 0 || len(raw) > 2<<20 {
		return payments.ErrInvalidSignature
	}
	if now.IsZero() {
		now = p.now()
	}
	if p.webhookAuthorization != "" && !VerifyWebhookAuthorization(singleHeader(headers, "Authorization"), p.webhookAuthorization) {
		return payments.ErrInvalidSignature
	}
	if p.webhookSecret != "" && !VerifyWebhookSignature(raw, singleHeader(headers, SignatureHeader), p.webhookSecret, now, p.tolerance) {
		return payments.ErrInvalidSignature
	}
	return nil
}

func (p *Provider) VerifyNotification(ctx context.Context, headers http.Header, raw []byte, now time.Time) (payments.Notification, error) {
	if now.IsZero() {
		now = p.now()
	}
	if err := p.AuthenticateWebhook(ctx, headers, raw, now); err != nil {
		return payments.Notification{}, err
	}
	var envelope WebhookEnvelope
	if json.Unmarshal(raw, &envelope) != nil || envelope.Event.Type == "" {
		return payments.Notification{}, payments.ErrInvalidSignature
	}
	event := envelope.Event
	parsed := ParseWebhook(envelope, now, p.allowSandbox)
	if parsed == nil || parsed.Subscription == nil {
		return payments.Notification{}, nil
	}
	switch event.Type {
	case "INITIAL_PURCHASE", "RENEWAL", "UNCANCELLATION", "PRODUCT_CHANGE", "SUBSCRIPTION_EXTENDED", "REFUND_REVERSED", "CANCELLATION", "EXPIRATION",
		"BILLING_ISSUE", "SUBSCRIPTION_PAUSED", "TEMPORARY_ENTITLEMENT_GRANT", "NON_RENEWING_PURCHASE":
	default:
		return payments.Notification{}, nil
	}
	subscription := parsed.Subscription
	transaction := event.OriginalTransaction
	if transaction == "" {
		transaction = event.TransactionID
	}
	if !validID(event.ID) || !validID(transaction) || !validID(subscription.CustomerID) {
		return payments.Notification{}, nil
	}
	occurred := event.TimestampMillis
	if occurred == 0 {
		occurred = event.PurchasedMillis
	}
	if occurred <= 0 || occurred > now.Add(p.tolerance).UnixMilli() {
		return payments.Notification{}, payments.ErrInvalidSignature
	}
	return payments.Notification{ID: event.ID, TransactionID: transaction, CustomerID: subscription.CustomerID, ProductID: subscription.ProductID,
		OccurredAt: time.UnixMilli(occurred).UTC(), Status: subscription.Status, AutoRenews: subscription.AutoRenews, PriceID: subscription.PriceID,
		ExpiresAt: subscription.ExpiresAt, Revoked: parsed.Type == "refund" || parsed.Type == "expired"}, nil
}
