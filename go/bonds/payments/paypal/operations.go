package paypal

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"net/http"
	"net/url"
	"regexp"
	"slices"
	"strconv"
	"strings"

	"github.com/molecule-dev/molecule/go/core/payments"
)

const (
	plansPath         = "/v1/billing/plans"
	subscriptionsPath = "/v1/billing/subscriptions"
	ordersPath        = "/v2/checkout/orders"
)

type Link struct {
	Href   string `json:"href"`
	Rel    string `json:"rel"`
	Method string `json:"method,omitempty"`
}

type ProductInput struct {
	Name, Description, Type, IdempotencyKey string
}

type PlanInput struct {
	ProductID, Name, Interval, Price, Currency, IdempotencyKey string
	IntervalCount                                              int
}

type Plan struct {
	ID          string  `json:"id"`
	ProductID   string  `json:"product_id"`
	Name        string  `json:"name,omitempty"`
	Status      string  `json:"status,omitempty"`
	Description string  `json:"description,omitempty"`
	Cycles      []Cycle `json:"billing_cycles,omitempty"`
}

type Amount struct {
	Value    string `json:"value"`
	Currency string `json:"currency_code"`
}

type Cycle struct {
	Frequency struct {
		Unit  string `json:"interval_unit"`
		Count int    `json:"interval_count"`
	} `json:"frequency"`
	TenureType  string `json:"tenure_type"`
	Sequence    int    `json:"sequence"`
	TotalCycles int    `json:"total_cycles"`
	Pricing     struct {
		FixedPrice Amount `json:"fixed_price"`
	} `json:"pricing_scheme"`
}

type Subscription struct {
	ID            string `json:"id"`
	Status        string `json:"status"`
	PlanID        string `json:"plan_id"`
	Buyer         string `json:"custom_id,omitempty"`
	Started       string `json:"start_time,omitempty"`
	Created       string `json:"create_time,omitempty"`
	Updated       string `json:"update_time,omitempty"`
	StatusUpdated string `json:"status_update_time,omitempty"`
	Subscriber    Person `json:"subscriber,omitzero"`
	Billing       struct {
		NextBilling    string `json:"next_billing_time,omitempty"`
		FailedPayments int    `json:"failed_payments_count,omitempty"`
		LastPayment    struct {
			Amount Amount `json:"amount,omitzero"`
			Time   string `json:"time,omitempty"`
		} `json:"last_payment,omitzero"`
	} `json:"billing_info,omitzero"`
	Links []Link `json:"links,omitempty"`
}

type Person struct {
	PayerID string `json:"payer_id,omitempty"`
	Email   string `json:"email_address,omitempty"`
	Name    struct {
		GivenName string `json:"given_name,omitempty"`
		Surname   string `json:"surname,omitempty"`
	} `json:"name,omitzero"`
}
type SubscriptionInput struct {
	PlanID, BuyerRef                      string
	SuccessURL, CancelURL, IdempotencyKey string
	Quantity                              int
}

type OrderInput struct {
	Amount, Currency, ProductID, BuyerRef string
	SuccessURL, CancelURL, IdempotencyKey string
}

type Capture struct {
	ID      string `json:"id"`
	Status  string `json:"status"`
	Created string `json:"create_time,omitempty"`
	Amount  Amount `json:"amount,omitzero"`
}

type PurchaseUnit struct {
	ProductID string `json:"reference_id,omitempty"`
	Buyer     string `json:"custom_id,omitempty"`
	Amount    Amount `json:"amount,omitzero"`
	Payments  struct {
		Captures []Capture `json:"captures,omitempty"`
	} `json:"payments,omitzero"`
}

type Order struct {
	ID      string         `json:"id"`
	Status  string         `json:"status"`
	Intent  string         `json:"intent,omitempty"`
	Created string         `json:"create_time,omitempty"`
	Payer   Person         `json:"payer,omitzero"`
	Units   []PurchaseUnit `json:"purchase_units,omitempty"`
	Links   []Link         `json:"links,omitempty"`
}

var decimalAmount = regexp.MustCompile(`^[0-9]{1,12}(?:\.[0-9]{1,3})?$`)
var currencyCode = regexp.MustCompile(`^[A-Z]{3}$`)

func amount(currency, value string) (Amount, bool) {
	if currency == "" {
		currency = "USD"
	}
	return Amount{Value: value, Currency: currency}, currencyCode.MatchString(currency) &&
		decimalAmount.MatchString(value) && strings.Trim(value, "0.") != ""
}

func redirect(raw string) bool {
	u, err := url.Parse(raw)
	if err != nil || u.Hostname() == "" || u.User != nil || len(raw) > 4096 {
		return false
	}
	loopback := u.Hostname() == "localhost" || u.Hostname() == "127.0.0.1" || u.Hostname() == "::1"
	return u.Scheme == "https" || (u.Scheme == "http" && loopback)
}

func approval(links []Link, session remote) string {
	base, _ := url.Parse(session.config.BaseURL)
	for _, link := range links {
		if link.Rel != "approve" && link.Rel != "payer-action" || !redirect(link.Href) {
			continue
		}
		u, _ := url.Parse(link.Href)
		host := strings.ToLower(u.Hostname())
		if u.Scheme == base.Scheme && strings.EqualFold(u.Host, base.Host) ||
			u.Scheme == "https" && (host == "www.paypal.com" || host == "www.sandbox.paypal.com") {
			return link.Href
		}
	}
	return ""
}

func (p *Provider) CreateProduct(ctx context.Context, input ProductInput) (string, error) {
	if input.Type == "" {
		input.Type = "SERVICE"
	}
	if strings.TrimSpace(input.Name) == "" || len(input.Name) > 127 ||
		!slices.Contains([]string{"PHYSICAL", "DIGITAL", "SERVICE"}, input.Type) {
		return "", ErrInput
	}
	session, err := p.connect()
	if err != nil {
		return "", err
	}
	payload := map[string]string{"name": input.Name, "type": input.Type, "category": "SOFTWARE"}
	if input.Description != "" {
		payload["description"] = input.Description
	}
	out, err := call[struct{ ID string }](ctx, p, session, http.MethodPost, "/v1/catalogs/products", input.IdempotencyKey,
		payload)
	if err != nil {
		return "", err
	}
	if !validID(out.ID, "PROD-") {
		return "", ErrResponse
	}
	return out.ID, nil
}

func (p *Provider) CreatePlan(ctx context.Context, input PlanInput) (string, error) {
	price, ok := amount(input.Currency, input.Price)
	if input.IntervalCount == 0 {
		input.IntervalCount = 1
	}
	if !ok || !validID(input.ProductID, "PROD-") || strings.TrimSpace(input.Name) == "" || len(input.Name) > 127 ||
		input.IntervalCount < 1 || !slices.Contains([]string{"DAY", "WEEK", "MONTH", "YEAR"}, input.Interval) {
		return "", ErrInput
	}
	session, err := p.connect()
	if err != nil {
		return "", err
	}
	cycle := Cycle{TenureType: "REGULAR", Sequence: 1}
	cycle.Frequency.Unit = input.Interval
	cycle.Frequency.Count = input.IntervalCount
	cycle.Pricing.FixedPrice = price
	payload := map[string]any{
		"product_id": input.ProductID, "name": input.Name, "billing_cycles": []Cycle{cycle},
		"payment_preferences": map[string]any{"auto_bill_outstanding": true, "payment_failure_threshold": 3},
	}
	out, err := call[Plan](ctx, p, session, http.MethodPost, plansPath, input.IdempotencyKey, payload)
	if err != nil {
		return "", err
	}
	if !validID(out.ID, "P-") {
		return "", ErrResponse
	}
	return out.ID, nil
}

func (p *Provider) GetPlan(ctx context.Context, id string) (Plan, error) {
	session, err := p.connect()
	if err != nil {
		return Plan{}, err
	}
	return p.getPlan(ctx, session, id)
}

func (p *Provider) getPlan(ctx context.Context, session remote, id string) (Plan, error) {
	if !validID(id, "P-") {
		return Plan{}, ErrInput
	}
	out, err := call[Plan](ctx, p, session, http.MethodGet, plansPath+"/"+id, "", nil)
	if err != nil {
		return Plan{}, err
	}
	if out.ID != id || !validID(out.ProductID, "PROD-") {
		return Plan{}, ErrResponse
	}
	return out, nil
}

type checkoutContext struct {
	ReturnURL string `json:"return_url"`
	CancelURL string `json:"cancel_url"`
	Action    string `json:"user_action"`
}

func (p *Provider) CreateCheckout(ctx context.Context, checkout payments.Checkout) (payments.HostedSession, error) {
	if checkout.ReferenceID == "" {
		return payments.HostedSession{}, ErrInput
	}
	return p.CreateSubscription(ctx, SubscriptionInput{
		PlanID: checkout.PriceID, BuyerRef: checkout.ReferenceID, Quantity: checkout.Quantity,
		SuccessURL: checkout.SuccessURL, CancelURL: checkout.CancelURL, IdempotencyKey: checkout.IdempotencyKey,
	})
}

// CreateSubscription starts approval for an existing plan. Specify BuyerRef
// when the subscription will be verified against an application account.
func (p *Provider) CreateSubscription(ctx context.Context, input SubscriptionInput) (payments.HostedSession, error) {
	if !validID(input.PlanID, "P-") || input.Quantity < 0 || uint64(input.Quantity) > 1<<53-1 ||
		len(input.BuyerRef) > 127 || !redirect(input.SuccessURL) || !redirect(input.CancelURL) {
		return payments.HostedSession{}, ErrInput
	}
	session, err := p.connect()
	if err != nil {
		return payments.HostedSession{}, err
	}
	payload := map[string]any{"plan_id": input.PlanID,
		"application_context": checkoutContext{input.SuccessURL, input.CancelURL, "SUBSCRIBE_NOW"}}
	if input.BuyerRef != "" {
		payload["custom_id"] = input.BuyerRef
	}
	if input.Quantity > 1 {
		payload["quantity"] = strconv.Itoa(input.Quantity)
	}
	out, err := call[Subscription](ctx, p, session, http.MethodPost, subscriptionsPath, input.IdempotencyKey, payload)
	if err != nil {
		return payments.HostedSession{}, err
	}
	return checkoutSession(out.ID, "I-", out.Links, session)
}

func checkoutSession(id, prefix string, links []Link, session remote) (payments.HostedSession, error) {
	location := approval(links, session)
	if !validID(id, prefix) || location == "" {
		return payments.HostedSession{}, ErrResponse
	}
	return payments.HostedSession{ID: id, URL: location}, nil
}

func (p *Provider) GetSubscription(ctx context.Context, id string) (Subscription, error) {
	session, err := p.connect()
	if err != nil {
		return Subscription{}, err
	}
	return p.getSubscription(ctx, session, id)
}

func (p *Provider) getSubscription(ctx context.Context, session remote, id string) (Subscription, error) {
	if !validID(id, "I-") {
		return Subscription{}, ErrInput
	}
	out, err := call[Subscription](ctx, p, session, http.MethodGet, subscriptionsPath+"/"+id, "", nil)
	if err != nil {
		return Subscription{}, err
	}
	if out.ID != id || !validID(out.PlanID, "P-") {
		return Subscription{}, ErrResponse
	}
	return out, nil
}

func (p *Provider) ReviseSubscription(ctx context.Context, id, planID, idempotency string) (payments.HostedSession, error) {
	session, err := p.connect()
	if err != nil {
		return payments.HostedSession{}, err
	}
	return p.reviseSubscription(ctx, session, id, planID, idempotency)
}

func (p *Provider) reviseSubscription(ctx context.Context, session remote, id, planID, idempotency string) (payments.HostedSession, error) {
	if !validID(id, "I-") || !validID(planID, "P-") {
		return payments.HostedSession{}, ErrInput
	}
	out, err := call[Subscription](ctx, p, session, http.MethodPost, subscriptionsPath+"/"+id+"/revise", idempotency, map[string]string{"plan_id": planID})
	if err != nil {
		return payments.HostedSession{}, err
	}
	if out.ID != id {
		return payments.HostedSession{}, ErrResponse
	}
	location := approval(out.Links, session)
	if location == "" && slices.ContainsFunc(out.Links, func(link Link) bool {
		return link.Rel == "approve" || link.Rel == "payer-action"
	}) {
		return payments.HostedSession{}, ErrResponse
	}
	return payments.HostedSession{ID: id, URL: location}, nil
}

func (p *Provider) CreateOrder(ctx context.Context, input OrderInput) (payments.HostedSession, error) {
	value, ok := amount(input.Currency, input.Amount)
	if !ok || len(input.ProductID) > 127 || len(input.BuyerRef) > 127 ||
		!redirect(input.SuccessURL) || !redirect(input.CancelURL) {
		return payments.HostedSession{}, ErrInput
	}
	session, err := p.connect()
	if err != nil {
		return payments.HostedSession{}, err
	}
	unit := map[string]any{"amount": value}
	if input.ProductID != "" {
		unit["reference_id"] = input.ProductID
	}
	if input.BuyerRef != "" {
		unit["custom_id"] = input.BuyerRef
	}
	payload := map[string]any{"intent": "CAPTURE", "purchase_units": []map[string]any{unit},
		"application_context": checkoutContext{input.SuccessURL, input.CancelURL, "PAY_NOW"}}
	out, err := call[Order](ctx, p, session, http.MethodPost, ordersPath, input.IdempotencyKey, payload)
	if err != nil {
		return payments.HostedSession{}, err
	}
	return checkoutSession(out.ID, "", out.Links, session)
}

func (p *Provider) GetOrder(ctx context.Context, id string) (Order, error) {
	session, err := p.connect()
	if err != nil {
		return Order{}, err
	}
	return p.order(ctx, session, id, false)
}

func (p *Provider) CaptureOrder(ctx context.Context, id string) (Order, error) {
	session, err := p.connect()
	if err != nil {
		return Order{}, err
	}
	return p.order(ctx, session, id, true)
}

func (p *Provider) order(ctx context.Context, session remote, id string, capture bool) (Order, error) {
	if !validID(id, "") {
		return Order{}, ErrInput
	}
	path := ordersPath + "/" + id
	method, retry := http.MethodGet, ""
	var body any
	if capture {
		hash := sha256.Sum256([]byte(id))
		path, method, retry = path+"/capture", http.MethodPost, "go-capture-"+hex.EncodeToString(hash[:13])
		body = struct{}{}
	}
	out, err := call[Order](ctx, p, session, method, path, retry, body)
	if err != nil {
		return Order{}, err
	}
	if out.ID != id {
		return Order{}, ErrResponse
	}
	return out, nil
}

func notFound(err error) bool {
	var failure *APIError
	return errors.As(err, &failure) && failure.Status == http.StatusNotFound
}
