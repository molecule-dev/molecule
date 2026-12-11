package paypal

import (
	"context"
	"encoding/json"
	"net/http"
	"net/url"
	"strings"
	"time"

	"github.com/molecule-dev/molecule/go/core/payments"
)

var _ payments.NotificationVerifier = (*Provider)(nil)

type Webhook struct {
	ID       string          `json:"id"`
	Type     string          `json:"event_type"`
	Created  string          `json:"create_time"`
	Resource json.RawMessage `json:"resource"`
}

type signatureRequest struct {
	Algorithm     string          `json:"auth_algo"`
	Certificate   string          `json:"cert_url"`
	Transmission  string          `json:"transmission_id"`
	Signature     string          `json:"transmission_sig"`
	TransmittedAt string          `json:"transmission_time"`
	WebhookID     string          `json:"webhook_id"`
	Event         json.RawMessage `json:"webhook_event"`
}

func uniqueHeader(headers http.Header, name string, limit int) string {
	values := headers.Values(name)
	if len(values) != 1 || len(values[0]) > limit || strings.ContainsAny(values[0], "\x00\r\n") {
		return ""
	}
	return strings.TrimSpace(values[0])
}

func paypalCertificate(raw string) bool {
	u, err := url.Parse(raw)
	if err != nil || u.Scheme != "https" || u.User != nil || u.Hostname() == "" || u.Path == "" ||
		u.RawQuery != "" || u.ForceQuery || u.Fragment != "" || (u.Port() != "" && u.Port() != "443") {
		return false
	}
	switch strings.ToLower(u.Hostname()) {
	case "api.paypal.com", "api.sandbox.paypal.com", "api-m.paypal.com", "api-m.sandbox.paypal.com":
		return true
	default:
		return false
	}
}

func (p *Provider) VerifyWebhook(ctx context.Context, headers http.Header, raw []byte) (Webhook, error) {
	session, err := p.connect()
	if err != nil {
		return Webhook{}, err
	}
	return p.verifyWebhook(ctx, session, headers, raw)
}

func (p *Provider) verifyWebhook(ctx context.Context, session remote, headers http.Header, raw []byte) (Webhook, error) {
	if session.config.WebhookID == "" {
		return Webhook{}, notConfigured(webhookEnv, "PayPal webhook verification")
	}
	if !validID(session.config.WebhookID, "") {
		return Webhook{}, payments.ErrProviderConfig
	}
	var event Webhook
	if len(raw) == 0 || len(raw) > 2<<20 || json.Unmarshal(raw, &event) != nil || !validID(event.ID, "") || event.Type == "" {
		return Webhook{}, payments.ErrInvalidSignature
	}
	input := signatureRequest{
		Algorithm: uniqueHeader(headers, "Paypal-Auth-Algo", 128), Certificate: uniqueHeader(headers, "Paypal-Cert-Url", 2048),
		Transmission: uniqueHeader(headers, "Paypal-Transmission-Id", 256), Signature: uniqueHeader(headers, "Paypal-Transmission-Sig", 8192),
		TransmittedAt: uniqueHeader(headers, "Paypal-Transmission-Time", 128), WebhookID: session.config.WebhookID, Event: raw,
	}
	if input.Algorithm == "" || input.Transmission == "" || input.Signature == "" || parseTime(input.TransmittedAt) == nil ||
		!paypalCertificate(input.Certificate) {
		return Webhook{}, payments.ErrInvalidSignature
	}
	status, err := call[struct {
		Verification string `json:"verification_status"`
	}](ctx, p, session, http.MethodPost, "/v1/notifications/verify-webhook-signature", "", input)
	if err != nil {
		return Webhook{}, err
	}
	if status.Verification != "SUCCESS" {
		return Webhook{}, payments.ErrInvalidSignature
	}
	return event, nil
}

// EventType maps a PayPal webhook event type to the shared simplified payment event vocabulary.
func EventType(eventType string) string {
	switch eventType {
	case "BILLING.SUBSCRIPTION.CREATED", "BILLING.SUBSCRIPTION.ACTIVATED":
		return "created"
	case "BILLING.SUBSCRIPTION.UPDATED", "BILLING.SUBSCRIPTION.RE-ACTIVATED", "PAYMENT.SALE.COMPLETED":
		return "renewed"
	case "BILLING.SUBSCRIPTION.CANCELLED":
		return "canceled"
	case "BILLING.SUBSCRIPTION.SUSPENDED":
		return "paused"
	case "BILLING.SUBSCRIPTION.EXPIRED":
		return "expired"
	case "PAYMENT.SALE.REFUNDED", "PAYMENT.SALE.REVERSED":
		return "refund"
	default:
		return eventType
	}
}

func (p *Provider) VerifyNotification(ctx context.Context, headers http.Header, raw []byte, now time.Time) (payments.Notification, error) {
	session, err := p.connect()
	if err != nil {
		return payments.Notification{}, err
	}
	event, err := p.verifyWebhook(ctx, session, headers, raw)
	if err != nil {
		return payments.Notification{}, err
	}
	var row Subscription
	switch event.Type {
	case "BILLING.SUBSCRIPTION.CREATED", "BILLING.SUBSCRIPTION.ACTIVATED", "BILLING.SUBSCRIPTION.UPDATED",
		"BILLING.SUBSCRIPTION.RE-ACTIVATED", "BILLING.SUBSCRIPTION.CANCELLED", "BILLING.SUBSCRIPTION.SUSPENDED",
		"BILLING.SUBSCRIPTION.EXPIRED", "BILLING.SUBSCRIPTION.PAYMENT.FAILED":
		if err := json.Unmarshal(event.Resource, &row); err != nil {
			return payments.Notification{}, payments.ErrInvalidSignature
		}
	case "PAYMENT.SALE.COMPLETED", "PAYMENT.SALE.REFUNDED", "PAYMENT.SALE.REVERSED":
		var sale struct {
			Agreement string `json:"billing_agreement_id"`
		}
		if err := json.Unmarshal(event.Resource, &sale); err != nil {
			return payments.Notification{}, payments.ErrInvalidSignature
		}
		if sale.Agreement == "" {
			return payments.Notification{}, nil
		}
		row, err = p.getSubscription(ctx, session, sale.Agreement)
		if err != nil {
			return payments.Notification{}, err
		}
	default:
		return payments.Notification{}, nil
	}
	if now.IsZero() {
		now = p.config.Now()
	}
	when := parseTime(event.Created)
	if when == nil || when.Unix() <= 0 || when.After(now.Add(5*time.Minute)) || !validID(row.ID, "I-") ||
		!validID(row.PlanID, "P-") {
		return payments.Notification{}, payments.ErrInvalidSignature
	}
	status := NormalizeStatus(row.Status)
	if status == payments.Pending || status == payments.Unknown {
		return payments.Notification{}, nil
	}
	if !validID(row.Subscriber.PayerID, "") {
		return payments.Notification{}, payments.ErrInvalidSignature
	}
	plan, err := p.planOrFallback(ctx, session, row.PlanID)
	if err != nil {
		return payments.Notification{}, err
	}
	normal := NormalizeSubscription(row, plan)
	revoked := normal.Status == payments.Canceled || normal.Status == payments.Expired ||
		event.Type == "PAYMENT.SALE.REFUNDED" || event.Type == "PAYMENT.SALE.REVERSED"
	return payments.Notification{
		ID: event.ID, TransactionID: row.ID, CustomerID: row.Subscriber.PayerID, ProductID: normal.ProductID,
		PriceID: row.PlanID, OccurredAt: *when, ExpiresAt: parseTime(row.Billing.NextBilling),
		Status: normal.Status, AutoRenews: normal.WillRenew && !revoked, Revoked: revoked,
	}, nil
}
