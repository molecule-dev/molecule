// Package stripe implements Stripe-hosted subscription and card setup operations.
package stripe

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/url"
	"regexp"
	"strconv"
	"strings"

	"github.com/molecule-dev/molecule/go/bonds/http/nethttp"
	"github.com/molecule-dev/molecule/go/core/httpclient"
	"github.com/molecule-dev/molecule/go/core/payments"
)

// Config chooses Stripe's credentials, endpoint and optional HTTP client.
type Config struct {
	APIKey        string
	WebhookSecret string
	BaseURL       string
	Client        httpclient.Client
}

// Provider implements the Stripe payment operations.
type Provider struct {
	http         httpclient.Client
	key, webhook string
}

var (
	_ payments.SubscriptionProvider = (*Provider)(nil)
	_ payments.SetupProvider        = (*Provider)(nil)
)

// New creates a transport. Keys are only sent to the configured endpoint.
func New(cfg Config) (*Provider, error) {
	if cfg.APIKey == "" && cfg.WebhookSecret == "" {
		return nil, payments.ErrProviderConfig
	}
	if cfg.BaseURL == "" {
		cfg.BaseURL = "https://api.stripe.com"
	}
	if cfg.Client == nil {
		client, err := nethttp.New(nethttp.Config{BaseURL: cfg.BaseURL})
		if err != nil {
			return nil, err
		}
		cfg.Client = client
	}
	return &Provider{http: cfg.Client, key: cfg.APIKey, webhook: cfg.WebhookSecret}, nil
}

type object struct {
	ID                 string `json:"id"`
	URL                string `json:"url"`
	Customer           string `json:"customer"`
	ClientSecret       string `json:"client_secret"`
	Status             string `json:"status"`
	LiveMode           bool   `json:"livemode"`
	CurrentPeriodStart int64  `json:"current_period_start"`
	CurrentPeriodEnd   int64  `json:"current_period_end"`
	CancelAtPeriodEnd  bool   `json:"cancel_at_period_end"`
	CanceledAt         int64  `json:"canceled_at"`
	Items              struct {
		Data []struct {
			CurrentPeriodStart int64 `json:"current_period_start"`
			CurrentPeriodEnd   int64 `json:"current_period_end"`
			Price              struct{ Product json.RawMessage }
		}
	} `json:"items"`
}

var identifier = regexp.MustCompile(`^[a-zA-Z0-9_]{3,160}$`)

func id(value, prefix string) bool {
	return strings.HasPrefix(value, prefix) && identifier.MatchString(value)
}

func (p *Provider) send(ctx context.Context, method, path, key string, form url.Values) (object, error) {
	if p.key == "" {
		return object{}, payments.ErrProviderConfig
	}
	headers := make(http.Header)
	headers.Set("Authorization", "Bearer "+p.key)
	if key != "" {
		if len(key) > 255 || strings.ContainsAny(key, "\r\n\x00") {
			return object{}, errors.New("stripe: invalid idempotency key")
		}
		headers.Set("Idempotency-Key", key)
	}
	request := httpclient.Request{URL: path, Method: method, Header: headers}
	if form != nil {
		headers.Set("Content-Type", "application/x-www-form-urlencoded")
		request.Body = form.Encode()
	}
	value, _, err := httpclient.JSON[object](ctx, p.http, request)
	return value, err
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

// Portal creates a hosted Stripe Billing Portal session.
func (p *Provider) Portal(ctx context.Context, customer, returnURL string) (payments.HostedSession, error) {
	if !id(customer, "cus_") || returnURL != "" && !validReturnURL(returnURL) {
		return payments.HostedSession{}, errors.New("stripe: invalid portal request")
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
		form := url.Values{}
		metadata(form, "metadata", input.Metadata)
		key := input.IdempotencyKey
		if key != "" {
			key += ":customer"
		}
		result, err := p.send(ctx, http.MethodPost, "/v1/customers", key, form)
		if err != nil {
			return payments.SetupIntent{}, err
		}
		customer = result.ID
		if !id(customer, "cus_") {
			return payments.SetupIntent{}, errors.New("stripe: customer response missing identifier")
		}
	}
	form := url.Values{"customer": {customer}, "usage": {"off_session"}, "payment_method_types[0]": {"card"}}
	metadata(form, "metadata", input.Metadata)
	result, err := p.send(ctx, http.MethodPost, "/v1/setup_intents", input.IdempotencyKey, form)
	if err != nil {
		return payments.SetupIntent{}, err
	}
	if !id(result.ID, "seti_") || result.ClientSecret == "" {
		return payments.SetupIntent{}, errors.New("stripe: SetupIntent response missing required fields")
	}
	return payments.SetupIntent{ID: result.ID, CustomerID: customer, ClientSecret: result.ClientSecret, LiveMode: result.LiveMode}, nil
}

func normalize(value object) payments.Subscription {
	statuses := map[string]payments.SubscriptionStatus{
		"active": payments.Active, "canceled": payments.Canceled, "incomplete": payments.Pending,
		"incomplete_expired": payments.Expired, "past_due": payments.PastDue, "paused": payments.Paused,
		"trialing": payments.Trialing, "unpaid": payments.PastDue,
	}
	status, ok := statuses[value.Status]
	if !ok {
		status = payments.Unknown
	}
	var product string
	start, end := value.CurrentPeriodStart, value.CurrentPeriodEnd
	if len(value.Items.Data) > 0 {
		item := value.Items.Data[0]
		if err := json.Unmarshal(item.Price.Product, &product); err != nil {
			var expanded struct{ ID string }
			if json.Unmarshal(item.Price.Product, &expanded) == nil {
				product = expanded.ID
			}
		}
		if start == 0 {
			start = item.CurrentPeriodStart
		}
		if end == 0 {
			end = item.CurrentPeriodEnd
		}
	}
	return payments.Subscription{Provider: "stripe", ID: value.ID, ProductID: product, Status: status,
		Active: status == payments.Active || status == payments.Trialing, WillRenew: !value.CancelAtPeriodEnd && status != payments.Canceled,
		CurrentPeriodStart: millis(start), CurrentPeriodEnd: millis(end), CanceledAt: millis(value.CanceledAt)}
}
func millis(seconds int64) *int64 {
	if seconds == 0 {
		return nil
	}
	value := seconds * 1000
	return &value
}
