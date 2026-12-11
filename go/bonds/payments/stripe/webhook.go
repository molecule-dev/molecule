package stripe

import (
	"context"
	"encoding/json"
	"net/http"
	"time"

	"github.com/molecule-dev/molecule/go/core/payments"
	"github.com/molecule-dev/molecule/go/internal/stripewire"
)

var _ payments.NotificationVerifier = (*Provider)(nil)

// EventType maps a Stripe webhook event type to the shared simplified payment event vocabulary.
func EventType(eventType string) string {
	switch eventType {
	case "customer.subscription.created":
		return "created"
	case "customer.subscription.updated", "customer.subscription.resumed", "customer.subscription.pending_update_applied":
		return "renewed"
	case "customer.subscription.deleted":
		return "canceled"
	case "customer.subscription.paused":
		return "paused"
	case "customer.subscription.pending_update_expired":
		return "expired"
	case "customer.subscription.trial_will_end":
		return "trial_ending"
	default:
		return eventType
	}
}

// VerifyWebhook verifies the original bytes with Stripe's timestamped v1 HMAC.
func (p *Provider) VerifyWebhook(payload []byte, signature string, now time.Time) (payments.Webhook, error) {
	return verifyWebhook(payload, signature, p.webhook, now)
}

// VerifyWebhookWithSecret verifies a Stripe webhook with an explicit secret override, falling back to the configured webhook secret.
func (p *Provider) VerifyWebhookWithSecret(payload []byte, signature, secretOverride string, now time.Time) (payments.Webhook, error) {
	secret := secretOverride
	if secret == "" {
		secret = p.webhook
	}
	return verifyWebhook(payload, signature, secret, now)
}

func verifyWebhook(payload []byte, signature, secret string, now time.Time) (payments.Webhook, error) {
	if secret == "" {
		return payments.Webhook{}, payments.MissingConfiguration("STRIPE_WEBHOOK_SECRET", "payment webhook verification")
	}
	if !stripewire.VerifySignature(payload, signature, secret, now, 5*time.Minute) {
		return payments.Webhook{}, payments.ErrInvalidSignature
	}
	var event struct {
		ID, Type string
		Created  int64
		Data     struct{ Object json.RawMessage }
	}
	if err := json.Unmarshal(payload, &event); err != nil || event.ID == "" || event.Type == "" || len(event.Data.Object) == 0 {
		return payments.Webhook{}, payments.ErrInvalidSignature
	}
	return payments.Webhook{ID: event.ID, Type: event.Type, Created: time.Unix(event.Created, 0).UTC(), Data: event.Data.Object}, nil
}

// VerifyNotification authenticates and normalizes Stripe subscription events.
func (p *Provider) VerifyNotification(ctx context.Context, headers http.Header, payload []byte, now time.Time) (payments.Notification, error) {
	if err := ctx.Err(); err != nil {
		return payments.Notification{}, err
	}
	if p.webhook == "" {
		return payments.Notification{}, payments.MissingConfiguration("STRIPE_WEBHOOK_SECRET", "payment webhook verification")
	}
	signatures := stripewire.HeaderValues(headers, "Stripe-Signature")
	if len(signatures) != 1 {
		return payments.Notification{}, payments.ErrInvalidSignature
	}
	event, err := p.VerifyWebhook(payload, signatures[0], now)
	if err != nil {
		return payments.Notification{}, err
	}
	switch EventType(event.Type) {
	case "created", "renewed", "canceled", "paused", "expired":
	default:
		return payments.Notification{}, nil
	}
	var subscription object
	if err := json.Unmarshal(event.Data, &subscription); err != nil || !id(event.ID, "evt_") ||
		!id(subscription.ID, "sub_") || !id(subscription.Customer, "cus_") || event.Created.Unix() <= 0 || event.Created.After(now.Add(5*time.Minute)) {
		return payments.Notification{}, payments.ErrInvalidSignature
	}
	normal := normalize(subscription)
	revoked := event.Type == "customer.subscription.deleted" || normal.Status == payments.Canceled || normal.Status == payments.Expired
	result := payments.Notification{
		ID: event.ID, TransactionID: subscription.ID, CustomerID: subscription.Customer,
		ProductID: normal.ProductID, OccurredAt: event.Created, Status: normal.Status,
		AutoRenews: !revoked && subscription.CanceledAt == 0 && !subscription.CancelAtPeriodEnd,
		Revoked:    revoked,
	}
	if len(subscription.Items.Data) > 0 {
		result.PriceID = subscription.Items.Data[0].Price.ID
	}
	if normal.CurrentPeriodEnd != nil {
		end := time.UnixMilli(*normal.CurrentPeriodEnd).UTC()
		result.ExpiresAt = &end
	}
	return result, nil
}
