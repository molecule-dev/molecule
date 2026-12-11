package stripe

import (
	"context"
	"encoding/json"
	"net/http"
	"strings"
	"time"

	"github.com/molecule-dev/molecule/go/core/payments"
	"github.com/molecule-dev/molecule/go/internal/stripewire"
)

var _ payments.NotificationVerifier = (*Provider)(nil)

// VerifyWebhook verifies the original bytes with Stripe's timestamped v1 HMAC.
func (p *Provider) VerifyWebhook(payload []byte, signature string, now time.Time) (payments.Webhook, error) {
	return verifyWebhook(payload, signature, p.webhook, now)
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

func webhookHeaderValues(headers http.Header, name string) []string {
	var values []string
	for key, entries := range headers {
		if strings.EqualFold(key, name) {
			values = append(values, entries...)
		}
	}
	return values
}

// VerifyNotification authenticates and normalizes Stripe subscription events.
func (p *Provider) VerifyNotification(ctx context.Context, headers http.Header, payload []byte, now time.Time) (payments.Notification, error) {
	if err := ctx.Err(); err != nil {
		return payments.Notification{}, err
	}
	if p.webhook == "" {
		return payments.Notification{}, payments.MissingConfiguration("STRIPE_WEBHOOK_SECRET", "payment webhook verification")
	}
	signatures := webhookHeaderValues(headers, "Stripe-Signature")
	if len(signatures) != 1 {
		return payments.Notification{}, payments.ErrInvalidSignature
	}
	event, err := p.VerifyWebhook(payload, signatures[0], now)
	if err != nil {
		return payments.Notification{}, err
	}
	switch event.Type {
	case "customer.subscription.created", "customer.subscription.updated", "customer.subscription.deleted":
	default:
		return payments.Notification{}, nil
	}
	var subscription object
	if err := json.Unmarshal(event.Data, &subscription); err != nil || !id(event.ID, "evt_") ||
		!id(subscription.ID, "sub_") || !id(subscription.Customer, "cus_") || event.Created.Unix() <= 0 || event.Created.After(now.Add(5*time.Minute)) {
		return payments.Notification{}, payments.ErrInvalidSignature
	}
	normal := normalize(subscription)
	result := payments.Notification{ID: event.ID, TransactionID: subscription.ID, CustomerID: subscription.Customer,
		ProductID: normal.ProductID, OccurredAt: event.Created, Status: normal.Status, AutoRenews: normal.WillRenew,
		Revoked: event.Type == "customer.subscription.deleted" || normal.Status == payments.Canceled || normal.Status == payments.Expired}
	if len(subscription.Items.Data) == 1 {
		result.PriceID = subscription.Items.Data[0].Price.ID
		if normal.CurrentPeriodEnd != nil {
			end := time.UnixMilli(*normal.CurrentPeriodEnd).UTC()
			result.ExpiresAt = &end
		}
	}
	return result, nil
}
