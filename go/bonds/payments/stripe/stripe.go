// Package stripe implements Stripe-hosted subscription and card setup operations.
package stripe

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/url"
	"os"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/http/nethttp"
	"github.com/molecule-dev/molecule/go/core/httpclient"
	"github.com/molecule-dev/molecule/go/core/payments"
)

// Config chooses Stripe's credentials, endpoint and optional HTTP client.
type Config struct {
	APIKey               string            `json:"-"`
	WebhookSecret        string            `json:"-"`
	ConnectWebhookSecret string            `json:"-"`
	BaseURL              string            `json:"-"`
	Client               httpclient.Client `json:"-"`
	Clock                func() time.Time  `json:"-"`
}

func (Config) String() string     { return "Stripe payment configuration" }
func (c Config) GoString() string { return c.String() }

// Provider implements the Stripe payment operations.
type Provider struct {
	http                         httpclient.Client
	key, webhook, connectWebhook string
	clock                        func() time.Time
}

func (*Provider) String() string     { return "Stripe payment provider" }
func (p *Provider) GoString() string { return p.String() }

var (
	_ payments.SubscriptionProvider       = (*Provider)(nil)
	_ payments.PeriodCancellationProvider = (*Provider)(nil)
	_ payments.SubscriptionChangeProvider = (*Provider)(nil)
	_ payments.MethodProvider             = (*Provider)(nil)
	_ payments.Verifier                   = (*Provider)(nil)
)

// New creates a transport. Keys are only sent to the configured endpoint.
func New(cfg Config) (*Provider, error) {
	if cfg.ConnectWebhookSecret == "" {
		cfg.ConnectWebhookSecret = os.Getenv("STRIPE_CONNECT_WEBHOOK_SECRET")
	}
	if cfg.APIKey == "" && cfg.WebhookSecret == "" && cfg.ConnectWebhookSecret == "" {
		return nil, payments.MissingConfiguration("STRIPE_SECRET_KEY", "payments")
	}
	if cfg.BaseURL == "" {
		cfg.BaseURL = "https://api.stripe.com"
	}
	if cfg.Client == nil {
		client, err := nethttp.New(nethttp.Config{BaseURL: cfg.BaseURL, Timeout: 15 * time.Second, RejectRedirects: true})
		if err != nil {
			return nil, err
		}
		cfg.Client = client
	}
	return &Provider{http: cfg.Client, key: cfg.APIKey, webhook: cfg.WebhookSecret, connectWebhook: cfg.ConnectWebhookSecret, clock: cfg.Clock}, nil
}

type object struct {
	ID                 string          `json:"id"`
	URL                string          `json:"url"`
	Customer           string          `json:"customer"`
	ClientReference    string          `json:"client_reference_id"`
	Mode               string          `json:"mode"`
	PaymentStatus      string          `json:"payment_status"`
	Subscription       json.RawMessage `json:"subscription"`
	ClientSecret       string          `json:"client_secret"`
	Status             string          `json:"status"`
	LiveMode           bool            `json:"livemode"`
	CurrentPeriodStart int64           `json:"current_period_start"`
	CurrentPeriodEnd   int64           `json:"current_period_end"`
	CancelAtPeriodEnd  bool            `json:"cancel_at_period_end"`
	CanceledAt         int64           `json:"canceled_at"`
	Card               *struct {
		Last4    string `json:"last4"`
		Brand    string `json:"brand"`
		ExpMonth int64  `json:"exp_month"`
		ExpYear  int64  `json:"exp_year"`
	} `json:"card"`
	Items struct {
		Data []struct {
			ID                 string `json:"id"`
			CurrentPeriodStart int64  `json:"current_period_start"`
			CurrentPeriodEnd   int64  `json:"current_period_end"`
			Price              struct {
				ID      string
				Product json.RawMessage
			}
		}
	} `json:"items"`
}

var identifier = regexp.MustCompile(`^[a-zA-Z0-9_]{3,160}$`)

func id(value, prefix string) bool {
	return len(value) > len(prefix) && strings.HasPrefix(value, prefix) && identifier.MatchString(value)
}

func (p *Provider) send(ctx context.Context, method, path, key string, form url.Values) (object, error) {
	return stripeRequest[object](ctx, p, method, path, "", key, form)
}

func stripeRequest[T any](ctx context.Context, p *Provider, method, path, account, key string, form url.Values) (T, error) {
	value, _, err := stripeResponse[T](ctx, p, method, path, account, key, form)
	return value, err
}

func stripeResponse[T any](ctx context.Context, p *Provider, method, path, account, key string, form url.Values) (T, httpclient.Response, error) {
	var zero T
	if p.key == "" {
		return zero, httpclient.Response{}, payments.MissingConfiguration("STRIPE_SECRET_KEY", "payments")
	}
	headers := make(http.Header)
	headers.Set("Authorization", "Bearer "+p.key)
	if account != "" {
		if !id(account, "acct_") {
			return zero, httpclient.Response{}, errors.New("stripe: invalid connected account scope")
		}
		headers.Set("Stripe-Account", account)
	}
	if key != "" {
		if len(key) > 255 || strings.TrimSpace(key) != key || strings.ContainsAny(key, "\r\n\x00") {
			return zero, httpclient.Response{}, errors.New("stripe: invalid idempotency key")
		}
		headers.Set("Idempotency-Key", key)
	}
	request := httpclient.Request{URL: path, Method: method, Header: headers}
	if form != nil {
		headers.Set("Content-Type", "application/x-www-form-urlencoded")
		request.Body = form.Encode()
	}
	return httpclient.JSON[T](ctx, p.http, request)
}

func validateMetadata(values map[string]string) error {
	if len(values) > 50 {
		return errors.New("stripe: too many metadata fields")
	}
	for key, value := range values {
		if key == "" || len(key) > 40 || len(value) > 500 || strings.ContainsAny(key, "[]\r\n\x00") {
			return errors.New("stripe: invalid metadata field")
		}
	}
	return nil
}

func metadata(form url.Values, base string, values map[string]string) {
	for key, value := range values {
		form.Set(base+"["+key+"]", value)
	}
}

func expandedID(raw json.RawMessage) string {
	var result string
	if json.Unmarshal(raw, &result) == nil {
		return result
	}
	var expanded struct{ ID string }
	if json.Unmarshal(raw, &expanded) == nil {
		return expanded.ID
	}
	return ""
}

func validReturnURL(raw string) bool {
	parsed, err := url.Parse(raw)
	return err == nil && parsed.Hostname() != "" && parsed.User == nil && (parsed.Scheme == "http" || parsed.Scheme == "https")
}

// CreateCheckout creates a subscription-mode Stripe checkout session.
func (p *Provider) CreateCheckout(ctx context.Context, input payments.Checkout) (payments.HostedSession, error) {
	if !id(input.PriceID, "price_") || !validReturnURL(input.SuccessURL) || !validReturnURL(input.CancelURL) ||
		input.CustomerID != "" && !id(input.CustomerID, "cus_") {
		return payments.HostedSession{}, errors.New("stripe: invalid checkout request")
	}
	if err := validateMetadata(input.Metadata); err != nil {
		return payments.HostedSession{}, err
	}
	form := url.Values{
		"mode": {"subscription"}, "payment_method_types[0]": {"card"},
		"line_items[0][price]": {input.PriceID}, "line_items[0][quantity]": {strconv.Itoa(max(1, input.Quantity))},
		"success_url": {input.SuccessURL}, "cancel_url": {input.CancelURL},
	}
	if input.CustomerID != "" {
		form.Set("customer", input.CustomerID)
	}
	if input.ReferenceID != "" {
		form.Set("client_reference_id", input.ReferenceID)
	}
	metadata(form, "metadata", input.Metadata)
	metadata(form, "subscription_data[metadata]", input.Metadata)
	result, err := p.send(ctx, http.MethodPost, "/v1/checkout/sessions", input.IdempotencyKey, form)
	return payments.HostedSession{ID: result.ID, URL: result.URL}, err
}

type CheckoutDetails struct {
	ID             string  `json:"id"`
	URL            *string `json:"url"`
	SubscriptionID string  `json:"subscription,omitempty"`
}

func (CheckoutDetails) String() string     { return "Stripe checkout session" }
func (c CheckoutDetails) GoString() string { return c.String() }

// GetCheckoutSession returns the hosted URL and subscription assigned to a known checkout ID.
func (p *Provider) GetCheckoutSession(ctx context.Context, session string) (CheckoutDetails, error) {
	if !id(session, "cs_") {
		return CheckoutDetails{}, payments.ErrInvalidProof
	}
	result, err := p.send(ctx, http.MethodGet, "/v1/checkout/sessions/"+session, "", nil)
	if err != nil {
		return CheckoutDetails{}, err
	}
	subscription := expandedID(result.Subscription)
	if result.ID != session || subscription != "" && !id(subscription, "sub_") || result.URL != "" && !validReturnURL(result.URL) {
		return CheckoutDetails{}, payments.ErrInvalidProof
	}
	details := CheckoutDetails{ID: result.ID, SubscriptionID: subscription}
	if result.URL != "" {
		details.URL = &result.URL
	}
	return details, nil
}

// Portal creates a hosted Stripe Billing Portal session.
func (p *Provider) Portal(ctx context.Context, customer, returnURL string) (payments.HostedSession, error) {
	if !id(customer, "cus_") || returnURL != "" && !validReturnURL(returnURL) {
		return payments.HostedSession{}, errors.New("stripe: invalid portal request")
	}
	if returnURL == "" {
		for _, env := range []string{"APP_ORIGIN", "ORIGIN"} {
			if candidate := strings.TrimSpace(os.Getenv(env)); candidate != "" && validReturnURL(candidate) {
				returnURL = candidate
				break
			}
		}
	}
	form := url.Values{"customer": {customer}}
	if returnURL != "" {
		form.Set("return_url", returnURL)
	}
	result, err := p.send(ctx, http.MethodPost, "/v1/billing_portal/sessions", "", form)
	return payments.HostedSession{ID: result.ID, URL: result.URL}, err
}

// Subscription reads normalized Stripe subscription state.
func (p *Provider) Subscription(ctx context.Context, subscription string) (payments.Subscription, error) {
	if !id(subscription, "sub_") {
		return payments.Subscription{}, errors.New("stripe: invalid subscription ID")
	}
	result, err := p.send(ctx, http.MethodGet, "/v1/subscriptions/"+subscription, "", nil)
	if err != nil {
		return payments.Subscription{}, err
	}
	return normalize(result), nil
}

// CancelSubscription cancels an explicitly named Stripe subscription.
func (p *Provider) CancelSubscription(ctx context.Context, subscription string) (payments.Subscription, error) {
	if !id(subscription, "sub_") {
		return payments.Subscription{}, errors.New("stripe: invalid subscription ID")
	}
	result, err := p.send(ctx, http.MethodDelete, "/v1/subscriptions/"+subscription, "", nil)
	if err != nil {
		return payments.Subscription{}, err
	}
	return normalize(result), nil
}

func (p *Provider) ScheduleCancellation(ctx context.Context, subscription, customer string) (payments.Subscription, error) {
	state, err := p.ownedSubscription(ctx, subscription, customer)
	if err != nil {
		return payments.Subscription{}, err
	}
	if state.Status == "canceled" || state.Status == "incomplete_expired" {
		return payments.Subscription{}, payments.ErrSubscriptionEnded
	}
	if state.CancelAtPeriodEnd {
		return normalize(state), nil
	}
	value, err := p.send(ctx, http.MethodPost, "/v1/subscriptions/"+subscription, "", url.Values{"cancel_at_period_end": {"true"}})
	if err != nil {
		return payments.Subscription{}, err
	}
	if value.ID != subscription || value.Customer != customer || !value.CancelAtPeriodEnd {
		return payments.Subscription{}, payments.ErrInvalidProof
	}
	return normalize(value), nil
}

func (p *Provider) ChangeSubscription(ctx context.Context, change payments.SubscriptionChange) (payments.Subscription, error) {
	if !id(change.PriceID, "price_") || change.Quantity < 1 || change.Quantity > 100 {
		return payments.Subscription{}, payments.ErrInvalidProof
	}
	state, err := p.ownedSubscription(ctx, change.SubscriptionID, change.CustomerID)
	if err != nil {
		return payments.Subscription{}, err
	}
	switch state.Status {
	case "canceled", "incomplete_expired":
		return payments.Subscription{}, payments.ErrSubscriptionEnded
	case "active", "trialing":
	default:
		return payments.Subscription{}, payments.ErrInvalidProof
	}
	if len(state.Items.Data) != 1 || !id(state.Items.Data[0].ID, "si_") {
		return payments.Subscription{}, payments.ErrInvalidProof
	}
	form := url.Values{"proration_behavior": {"always_invoice"}, "payment_behavior": {"error_if_incomplete"},
		"items[0][id]": {state.Items.Data[0].ID}, "items[0][price]": {change.PriceID}, "items[0][quantity]": {strconv.Itoa(change.Quantity)}}
	value, err := p.send(ctx, http.MethodPost, "/v1/subscriptions/"+change.SubscriptionID, change.IdempotencyKey, form)
	if err != nil {
		return payments.Subscription{}, err
	}
	if value.ID != change.SubscriptionID || value.Customer != change.CustomerID || len(value.Items.Data) != 1 || value.Items.Data[0].Price.ID != change.PriceID ||
		!payments.IsActiveStatus(payments.SubscriptionStatus(value.Status)) {
		return payments.Subscription{}, payments.ErrInvalidProof
	}
	return normalize(value), nil
}

func (p *Provider) ownedSubscription(ctx context.Context, subscription, customer string) (object, error) {
	if !id(subscription, "sub_") || !id(customer, "cus_") {
		return object{}, payments.ErrInvalidProof
	}
	state, err := p.send(ctx, http.MethodGet, "/v1/subscriptions/"+subscription, "", nil)
	if err != nil {
		return object{}, err
	}
	if state.ID != subscription || state.Customer != customer {
		return object{}, payments.ErrInvalidProof
	}
	return state, nil
}

// CreateSetup creates a card SetupIntent. It provisions a customer only when absent.
func (p *Provider) CreateSetup(ctx context.Context, input payments.SetupInput) (payments.SetupIntent, error) {
	if input.CustomerID != "" && !id(input.CustomerID, "cus_") {
		return payments.SetupIntent{}, errors.New("stripe: invalid customer ID")
	}
	if err := validateMetadata(input.Metadata); err != nil {
		return payments.SetupIntent{}, err
	}
	customer := input.CustomerID
	if customer == "" {
		key := input.IdempotencyKey
		if key != "" {
			key += ":customer"
		}
		var err error
		customer, err = p.CreateCustomer(ctx, payments.CustomerInput{Metadata: input.Metadata, IdempotencyKey: key})
		if err != nil {
			return payments.SetupIntent{}, err
		}
	}
	form := url.Values{"customer": {customer}, "usage": {"off_session"}, "payment_method_types[0]": {"card"}}
	metadata(form, "metadata", input.Metadata)
	result, err := p.send(ctx, http.MethodPost, "/v1/setup_intents", input.IdempotencyKey, form)
	if err != nil {
		return payments.SetupIntent{}, err
	}
	if !id(result.ID, "seti_") || result.ClientSecret == "" || result.Customer != "" && result.Customer != customer {
		return payments.SetupIntent{}, payments.ErrInvalidSetup
	}
	return payments.SetupIntent{ID: result.ID, CustomerID: customer, ClientSecret: result.ClientSecret, LiveMode: result.LiveMode}, nil
}

// CreateCustomer creates a durable Stripe customer for saved cards.
func (p *Provider) CreateCustomer(ctx context.Context, input payments.CustomerInput) (string, error) {
	if err := validateMetadata(input.Metadata); err != nil {
		return "", err
	}
	form := url.Values{}
	metadata(form, "metadata", input.Metadata)
	result, err := p.send(ctx, http.MethodPost, "/v1/customers", input.IdempotencyKey, form)
	if err != nil {
		return "", err
	}
	if !id(result.ID, "cus_") {
		return "", errors.New("stripe: customer response missing identifier")
	}
	return result.ID, nil
}

// Card retrieves masked data and the customer Stripe attached the card to.
func (p *Provider) Card(ctx context.Context, method string) (payments.Card, error) {
	if !id(method, "pm_") {
		return payments.Card{}, payments.ErrMethodMissing
	}
	result, err := p.send(ctx, http.MethodGet, "/v1/payment_methods/"+method, "", nil)
	var upstream *httpclient.Error
	if errors.As(err, &upstream) && upstream.Status == http.StatusNotFound {
		return payments.Card{}, payments.ErrMethodMissing
	}
	if err != nil {
		return payments.Card{}, err
	}
	if result.ID != method || result.Card == nil {
		return payments.Card{}, payments.ErrMethodMissing
	}
	card := result.Card
	return payments.Card{ID: result.ID, CustomerID: result.Customer, Last4: card.Last4, Brand: card.Brand,
		ExpMonth: card.ExpMonth, ExpYear: card.ExpYear}, nil
}

// DetachCard removes a stored method from its Stripe customer.
func (p *Provider) DetachCard(ctx context.Context, method string) error {
	if !id(method, "pm_") {
		return payments.ErrMethodMissing
	}
	_, err := p.send(ctx, http.MethodPost, "/v1/payment_methods/"+method+"/detach", "", url.Values{})
	return err
}

// NormalizeSubscriptionStatus maps Stripe's status onto the shared subscription contract.
func NormalizeSubscriptionStatus(raw string) payments.SubscriptionStatus {
	statuses := map[string]payments.SubscriptionStatus{
		"active": payments.Active, "canceled": payments.Canceled, "incomplete": payments.Pending,
		"incomplete_expired": payments.Expired, "past_due": payments.PastDue, "paused": payments.Paused,
		"trialing": payments.Trialing, "unpaid": payments.PastDue,
	}
	status, ok := statuses[raw]
	if !ok {
		return payments.Unknown
	}
	return status
}

func normalize(value object) payments.Subscription {
	status := NormalizeSubscriptionStatus(value.Status)
	var product string
	start, end := value.CurrentPeriodStart, value.CurrentPeriodEnd
	if len(value.Items.Data) > 0 {
		item := value.Items.Data[0]
		product = expandedID(item.Price.Product)
		if start == 0 {
			start = item.CurrentPeriodStart
		}
		if end == 0 {
			end = item.CurrentPeriodEnd
		}
	}
	return payments.Subscription{Provider: "stripe", ID: value.ID, ProductID: product, Status: status,
		Active: payments.IsActiveStatus(status), WillRenew: !value.CancelAtPeriodEnd && status != payments.Canceled,
		CurrentPeriodStart: millis(start), CurrentPeriodEnd: millis(end), CanceledAt: millis(value.CanceledAt)}
}
func millis(seconds int64) *int64 {
	if seconds == 0 {
		return nil
	}
	value := seconds * 1000
	return &value
}
