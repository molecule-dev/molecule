package capture

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/molecule-dev/molecule/go/core/payments"
	"github.com/molecule-dev/molecule/go/internal/stripewire"
)

var _ payments.NotificationVerifier = (*Provider)(nil)

type BuildWebhook struct {
	Type, SubscriptionID, CheckoutSessionID string
	Object                                  json.RawMessage
	SignedAt                                time.Time
	Secret                                  string `json:"-"`
}

func (BuildWebhook) String() string     { return "simulated payments webhook fixture" }
func (w BuildWebhook) GoString() string { return w.String() }

type WebhookRequest struct {
	Body    []byte
	Headers http.Header
	ID      string
}

type ParsedWebhookEvent struct {
	Type         string               `json:"type"`
	Subscription *WebhookSubscription `json:"subscription,omitempty"`
}

type WebhookSubscription struct {
	CustomerID string                      `json:"customerId,omitempty"`
	ProductID  string                      `json:"productId,omitempty"`
	PriceID    string                      `json:"priceId,omitempty"`
	ExpiresAt  string                      `json:"expiresAt,omitempty"`
	Status     payments.SubscriptionStatus `json:"status"`
	IsActive   bool                        `json:"isActive"`
	AutoRenews bool                        `json:"autoRenews"`
}

type subscriptionEvent struct {
	ID, Customer, Status string
	PeriodEnd            int64 `json:"current_period_end"`
	CancelAtPeriodEnd    bool  `json:"cancel_at_period_end"`
	CanceledAt           int64 `json:"canceled_at"`
	Items                struct {
		Data []struct {
			PeriodEnd *int64 `json:"current_period_end"`
			Price     struct{ ID, Product string }
		}
	}
}

type parsedWebhook struct {
	ParsedWebhookEvent
	subscriptionID string
	expiration     time.Time
}

// SignWebhookPayload signs the exact bytes received by a capture route.
func SignWebhookPayload(payload []byte, secret string, at time.Time) string {
	stamp := strconv.FormatInt(at.Unix(), 10)
	mac := hmac.New(sha256.New, []byte(secret))
	_, _ = mac.Write([]byte(stamp + "."))
	_, _ = mac.Write(payload)
	return "t=" + stamp + ",v1=" + hex.EncodeToString(mac.Sum(nil))
}

// VerifyWebhookSignature verifies raw fixture bytes within a bounded replay window.
// A zero tolerance selects the default replay window.
func VerifyWebhookSignature(payload []byte, header, secret string, now time.Time, tolerance time.Duration) bool {
	if now.IsZero() {
		now = time.Now()
	}
	if tolerance == 0 {
		tolerance = DefaultWebhookTolerance
	}
	return stripewire.VerifySignature(payload, header, secret, now, tolerance)
}

func (p *Provider) buildSubscriptionObject(sub *Subscription) ([]byte, error) {
	price, _ := p.price(sub.PriceID)
	var canceledAt *int64
	if !sub.CanceledAt.IsZero() {
		unix := sub.CanceledAt.Unix()
		canceledAt = &unix
	}
	item := map[string]any{
		"id": sub.ItemID, "object": "subscription_item", "quantity": sub.Quantity,
		"current_period_start": sub.PeriodStart.Unix(), "current_period_end": sub.PeriodEnd.Unix(),
		"price": map[string]any{"id": sub.PriceID, "object": "price", "product": sub.ProductID,
			"unit_amount": price.UnitAmount, "currency": fallback(price.Currency, "usd"),
			"recurring": map[string]string{"interval": fallback(price.Interval, "month")}},
	}
	return json.Marshal(map[string]any{
		"id": sub.ID, "object": "subscription", "customer": sub.CustomerID, "status": sub.Status,
		"cancel_at_period_end": sub.CancelAtPeriodEnd, "canceled_at": canceledAt,
		"current_period_start": sub.PeriodStart.Unix(), "current_period_end": sub.PeriodEnd.Unix(),
		"start_date": sub.CreatedAt.Unix(), "livemode": false, "metadata": map[string]string{"go-user-id": "go-" + sub.UserID},
		"items": map[string]any{"object": "list", "data": []map[string]any{item}},
	})
}

func fallback(value, defaultValue string) string {
	if value == "" {
		return defaultValue
	}
	return value
}

func checkoutObject(session *CheckoutSession) ([]byte, error) {
	var subscription *string
	paymentStatus := "unpaid"
	if session.Status == "complete" {
		paymentStatus, subscription = "paid", &session.SubscriptionID
	}
	return json.Marshal(map[string]any{
		"id": session.ID, "object": "checkout.session", "mode": "subscription", "status": session.Status,
		"payment_status": paymentStatus, "customer": session.CustomerID, "subscription": subscription,
		"client_reference_id": session.UserID, "metadata": map[string]string{"go-user-id": "go-" + session.UserID},
		"url": session.URL, "success_url": session.URL, "cancel_url": session.CancelURL, "created": session.CreatedAt.Unix(), "livemode": false,
	})
}

func (p *Provider) BuildWebhookRequest(input BuildWebhook) (WebhookRequest, error) {
	if input.Type == "" || len(input.Type) > 128 {
		return WebhookRequest{}, payments.ErrProviderConfig
	}
	p.ledger.mu.Lock()
	defer p.ledger.mu.Unlock()
	when := input.SignedAt
	if when.IsZero() {
		when = p.now()
	}
	var object []byte
	var err error
	switch {
	case input.SubscriptionID != "":
		sub := p.subscription(input.SubscriptionID)
		if sub == nil {
			return WebhookRequest{}, ErrNotFound
		}
		object, err = p.buildSubscriptionObject(sub)
	case input.CheckoutSessionID != "":
		session := p.session(input.CheckoutSessionID)
		if session == nil {
			return WebhookRequest{}, ErrNotFound
		}
		object, err = checkoutObject(session)
	default:
		if len(input.Object) > 2<<20 || !json.Valid(input.Object) || len(input.Object) == 0 ||
			!strings.HasPrefix(strings.TrimSpace(string(input.Object)), "{") {
			return WebhookRequest{}, ErrInvalidState
		}
		object = input.Object
	}
	if err != nil {
		return WebhookRequest{}, err
	}
	eventID := p.ledger.next("go-evt")
	payload, err := json.Marshal(map[string]any{
		"id": eventID, "type": input.Type, "object": "event", "created": when.Unix(),
		"livemode": false, "pending_webhooks": 1, "request": map[string]any{"id": nil, "idempotency_key": nil},
		"data": map[string]json.RawMessage{"object": object},
	})
	if err != nil {
		return WebhookRequest{}, err
	}
	if len(payload) > 2<<20 {
		return WebhookRequest{}, ErrInvalidState
	}
	headers := make(http.Header)
	headers.Set("Content-Type", "application/json")
	signature := SignWebhookPayload(payload, fallback(input.Secret, p.secret), when)
	headers.Set(SignatureHeader, signature)
	p.ledger.records.WebhookEvents = append(p.ledger.records.WebhookEvents, WebhookEvent{
		ID: eventID, Type: input.Type, RawBody: string(payload), Signature: signature, CreatedAt: p.now(),
	})
	return WebhookRequest{Body: payload, Headers: headers, ID: eventID}, nil
}

func Status(value string) payments.SubscriptionStatus {
	switch value {
	case "active", "canceled", "past_due", "paused", "trialing":
		return payments.SubscriptionStatus(value)
	case "incomplete":
		return payments.Pending
	case "incomplete_expired":
		return payments.Expired
	case "unpaid":
		return payments.PastDue
	default:
		return payments.Unknown
	}
}

func EventType(value string) string {
	switch value {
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
		return value
	}
}

// ParseWebhookEvent reads the normalized result from an already authenticated event.
func ParseWebhookEvent(event payments.Webhook) (ParsedWebhookEvent, error) {
	result, err := parseWebhookEvent(event)
	return result.ParsedWebhookEvent, err
}

func parseWebhookEvent(event payments.Webhook) (parsedWebhook, error) {
	result := parsedWebhook{ParsedWebhookEvent: ParsedWebhookEvent{Type: EventType(event.Type)}}
	if !strings.HasPrefix(event.Type, "customer.subscription.") {
		return result, nil
	}
	var object subscriptionEvent
	if len(event.Data) != 0 && json.Unmarshal(event.Data, &object) != nil {
		return parsedWebhook{}, payments.ErrInvalidSignature
	}
	status := Status(object.Status)
	subscription := WebhookSubscription{
		CustomerID: object.Customer, Status: status,
		IsActive:   payments.IsActiveStatus(status),
		AutoRenews: event.Type != "customer.subscription.deleted" && object.CanceledAt == 0 && !object.CancelAtPeriodEnd,
	}
	end := object.PeriodEnd
	if len(object.Items.Data) > 0 {
		item := object.Items.Data[0]
		subscription.ProductID, subscription.PriceID = item.Price.Product, item.Price.ID
		if item.PeriodEnd != nil {
			end = *item.PeriodEnd
		}
	}
	if end != 0 {
		result.expiration = time.Unix(end, 0).UTC()
		subscription.ExpiresAt = result.expiration.Format("2006-01-02T15:04:05.000Z")
	}
	result.Subscription, result.subscriptionID = &subscription, object.ID
	return result, nil
}

func (p *Provider) verifyWebhook(headers http.Header, payload []byte, now time.Time) (payments.Webhook, parsedWebhook, error) {
	var input struct {
		ID, Type string
		Created  int64
		LiveMode bool `json:"livemode"`
		Data     struct{ Object json.RawMessage }
	}
	values := stripewire.HeaderValues(headers, SignatureHeader)
	signed := len(values) == 1 && VerifyWebhookSignature(payload, values[0], p.secret, now, p.config.WebhookTolerance)
	valid := signed && json.Unmarshal(payload, &input) == nil && input.Type != "" && input.ID != "" &&
		input.Created > 0 && !input.LiveMode
	var event payments.Webhook
	var parsed parsedWebhook
	if valid {
		event = payments.Webhook{ID: input.ID, Type: input.Type, Created: time.Unix(input.Created, 0).UTC(), Data: input.Data.Object}
		var err error
		parsed, err = parseWebhookEvent(event)
		if err != nil {
			valid = false
		}
	}
	delivery := Delivery{ID: input.ID, Type: input.Type, Verified: valid, ReceivedAt: now}
	if valid {
		delivery.Result = cloneParsedWebhookEvent(&parsed.ParsedWebhookEvent)
	}
	p.ledger.mu.Lock()
	p.ledger.records.Deliveries = append(p.ledger.records.Deliveries, delivery)
	defer p.ledger.mu.Unlock()
	if !valid {
		p.log("handleWebhookEvent", "", "null")
		return payments.Webhook{}, parsedWebhook{}, payments.ErrInvalidSignature
	}
	p.log("handleWebhookEvent", input.ID, "ok")
	return event, parsed, nil
}

// HandleWebhookEvent verifies a signed capture webhook request and returns the normalized event.
func (p *Provider) HandleWebhookEvent(ctx context.Context, headers http.Header, payload []byte, now time.Time) (ParsedWebhookEvent, error) {
	if err := ctx.Err(); err != nil {
		return ParsedWebhookEvent{}, err
	}
	if now.IsZero() {
		now = p.now()
	}
	_, parsed, err := p.verifyWebhook(headers, payload, now.UTC())
	if err != nil {
		return ParsedWebhookEvent{}, err
	}
	return parsed.ParsedWebhookEvent, nil
}

func (p *Provider) VerifyNotification(ctx context.Context, headers http.Header, payload []byte, now time.Time) (payments.Notification, error) {
	if err := ctx.Err(); err != nil {
		return payments.Notification{}, err
	}
	if now.IsZero() {
		now = p.now()
	}
	event, parsed, err := p.verifyWebhook(headers, payload, now.UTC())
	if err != nil {
		return payments.Notification{}, err
	}
	if !strings.HasPrefix(event.Type, "customer.subscription.") {
		return payments.Notification{}, nil
	}
	switch EventType(event.Type) {
	case "created", "renewed", "canceled", "paused", "expired":
	default:
		return payments.Notification{}, nil
	}
	if parsed.Subscription == nil || parsed.subscriptionID == "" || parsed.Subscription.CustomerID == "" {
		return payments.Notification{}, payments.ErrInvalidSignature
	}
	subscription := parsed.Subscription
	revoked := parsed.Type == "canceled" || subscription.Status == payments.Canceled || subscription.Status == payments.Expired
	result := payments.Notification{ID: event.ID, TransactionID: parsed.subscriptionID, CustomerID: subscription.CustomerID, OccurredAt: event.Created,
		Status: subscription.Status, Revoked: revoked, AutoRenews: !revoked && subscription.AutoRenews,
		ProductID: subscription.ProductID, PriceID: subscription.PriceID}
	if !parsed.expiration.IsZero() {
		result.ExpiresAt = &parsed.expiration
	}
	return result, nil
}
