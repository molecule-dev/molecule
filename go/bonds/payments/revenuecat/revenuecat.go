// Package revenuecat verifies authenticated subscriber entitlements and webhook events.
package revenuecat

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"net/http"
	"net/url"
	"os"
	"regexp"
	"strconv"
	"strings"
	"time"
	"unicode"

	"github.com/molecule-dev/molecule/go/core/httpclient"
	"github.com/molecule-dev/molecule/go/core/payments"
	"github.com/molecule-dev/molecule/go/internal/vendorwire"
)

const DefaultBaseURL = "https://api.revenuecat.com/v1"

type Config struct {
	APIKey, BaseURL, WebhookAuthorization, WebhookSecret string
	AllowSandbox                                         bool
	WebhookTolerance, Timeout                            time.Duration
	ResolveAppUserID                                     func(context.Context, string) (string, error)
	Now                                                  func() time.Time
	Client                                               httpclient.Client
}

type Provider struct {
	apiKey, webhookAuthorization, webhookSecret string
	allowSandbox                                bool
	tolerance                                   time.Duration
	now                                         func() time.Time
	resolve                                     func(context.Context, string) (string, error)
	wire                                        vendorwire.Transport
}

var _ payments.Verifier = (*Provider)(nil)

var integerID = regexp.MustCompile(`^[0-9]{1,100}$`)
var apiErrorCode = regexp.MustCompile(`^(?:[0-9]{1,9}|[a-z][a-z0-9_.-]{0,31})$`)

type Entitlement struct {
	ProductID   string  `json:"product_identifier"`
	PurchasedAt string  `json:"purchase_date"`
	ExpiresAt   *string `json:"expires_date"`
	GraceUntil  *string `json:"grace_period_expires_date,omitempty"`
}

type Subscription struct {
	ResumeAt           string          `json:"auto_resume_date"`
	BillingIssue       string          `json:"billing_issues_detected_at"`
	ExpiresAt          string          `json:"expires_date"`
	GraceUntil         string          `json:"grace_period_expires_date"`
	IsSandbox          bool            `json:"is_sandbox"`
	OriginalPurchaseAt *string         `json:"original_purchase_date,omitempty"`
	OwnershipType      string          `json:"ownership_type,omitempty"`
	PeriodType         string          `json:"period_type"`
	PurchasedAt        string          `json:"purchase_date"`
	RefundedAt         string          `json:"refunded_at"`
	Store              string          `json:"store,omitempty"`
	Transaction        json.RawMessage `json:"store_transaction_id"`
	UnsubscribeAt      string          `json:"unsubscribe_detected_at"`
}

// NonSubscription is a one-time purchase reported by the subscriber API.
type NonSubscription struct {
	ID          string `json:"id"`
	IsSandbox   bool   `json:"is_sandbox,omitempty"`
	PurchasedAt string `json:"purchase_date"`
	Store       string `json:"store,omitempty"`
}

type Subscriber struct {
	Entitlements       map[string]Entitlement       `json:"entitlements"`
	FirstSeen          string                       `json:"first_seen,omitempty"`
	ManagementURL      *string                      `json:"management_url,omitempty"`
	NonSubscriptions   map[string][]NonSubscription `json:"non_subscriptions,omitempty"`
	OriginalUserID     string                       `json:"original_app_user_id"`
	OriginalPurchaseAt *string                      `json:"original_purchase_date,omitempty"`
	Subscriptions      map[string]Subscription      `json:"subscriptions"`
	entitlementOrder   []string
	subscriptionOrder  []string
}

// SubscriberResponse contains the customer and RevenueCat's response timestamp.
type SubscriberResponse struct {
	Subscriber    *Subscriber `json:"subscriber"`
	RequestDate   string      `json:"request_date,omitempty"`
	RequestMillis *int64      `json:"request_date_ms,omitempty"`
}

type Match struct {
	ProductID, EntitlementID string
	Subscription             Subscription
}

type APIError struct {
	Status int
	Code   string `json:"-"`
}

func (e *APIError) Error() string {
	return fmt.Sprintf("RevenueCat subscriber lookup failed (HTTP %d)", e.Status)
}

func New(config Config) (*Provider, error) {
	if config.APIKey == "" {
		config.APIKey = os.Getenv(apiKeyEnv)
	}
	if config.WebhookAuthorization == "" {
		config.WebhookAuthorization = os.Getenv(webhookAuthorizationEnv)
	}
	if config.WebhookSecret == "" {
		config.WebhookSecret = os.Getenv(webhookSigningEnv)
	}
	if config.BaseURL == "" {
		config.BaseURL = os.Getenv("REVENUECAT_BASE_URL")
		if config.BaseURL == "" {
			config.BaseURL = DefaultBaseURL
		}
	}
	if config.WebhookTolerance < 0 {
		return nil, payments.ErrProviderConfig
	}
	if config.WebhookTolerance == 0 {
		config.WebhookTolerance = DefaultSignatureTolerance
		if seconds, err := strconv.ParseFloat(os.Getenv("REVENUECAT_WEBHOOK_TOLERANCE_SECONDS"), 64); err == nil && !math.IsNaN(seconds) && !math.IsInf(seconds, 0) {
			if seconds < 0 || seconds >= float64(math.MaxInt64)/float64(time.Second) {
				return nil, payments.ErrProviderConfig
			}
			config.WebhookTolerance = time.Duration(seconds * float64(time.Second))
		}
	}
	if config.Now == nil {
		config.Now = time.Now
	}
	if config.ResolveAppUserID == nil {
		config.ResolveAppUserID = func(_ context.Context, user string) (string, error) { return user, nil }
	}
	wire, err := vendorwire.NewWithoutRedirects(config.BaseURL, config.Timeout, config.Client)
	if err != nil {
		return nil, err
	}
	return &Provider{
		apiKey: config.APIKey, webhookAuthorization: config.WebhookAuthorization, webhookSecret: config.WebhookSecret,
		tolerance: config.WebhookTolerance, now: config.Now, resolve: config.ResolveAppUserID, wire: wire,
		allowSandbox: config.AllowSandbox || os.Getenv("REVENUECAT_ALLOW_SANDBOX") == "true",
	}, nil
}

func (*Provider) Name() string                                { return "revenuecat" }
func (*Provider) String() string                              { return "RevenueCat payment provider" }
func (p *Provider) GoString() string                          { return p.String() }
func (*Provider) VerificationFlow() payments.VerificationFlow { return payments.StoreReceipt }

func validID(id string) bool {
	return strings.TrimSpace(id) != "" && len(id) <= 1024 && id != "." && id != ".." && !strings.ContainsFunc(id, unicode.IsControl)
}

func (p *Provider) GetSubscriber(ctx context.Context, id string) (Subscriber, error) {
	response, err := p.GetSubscriberResponse(ctx, id)
	if err != nil {
		return Subscriber{}, err
	}
	return *response.Subscriber, nil
}

// GetSubscriberResponse reads customer information using the configured API key.
func (p *Provider) GetSubscriberResponse(ctx context.Context, id string) (SubscriberResponse, error) {
	if p.apiKey == "" {
		return SubscriberResponse{}, missingConfiguration(apiKeyEnv, "purchase verification")
	}
	if !validID(id) {
		return SubscriberResponse{}, payments.ErrInvalidProof
	}
	headers := make(http.Header)
	headers.Set("Authorization", "Bearer "+p.apiKey)
	headers.Set("Accept", "application/json")
	path := "/subscribers/" + strings.ReplaceAll(url.QueryEscape(id), "+", "%20")
	response, err := p.wire.Do(ctx, httpclient.Request{Method: http.MethodGet, URL: path, Header: headers})
	if err != nil {
		if ctx.Err() != nil {
			return SubscriberResponse{}, ctx.Err()
		}
		failure := &APIError{Status: response.Status}
		var diagnostic struct{ Code json.RawMessage }
		if json.Unmarshal(response.Body, &diagnostic) == nil {
			var code string
			if json.Unmarshal(diagnostic.Code, &code) != nil {
				code = string(diagnostic.Code)
			}
			if apiErrorCode.MatchString(code) {
				failure.Code = code
			}
		}
		if response.Status == http.StatusNotFound {
			return SubscriberResponse{}, errors.Join(payments.ErrInvalidProof, failure)
		}
		return SubscriberResponse{}, failure
	}
	var body SubscriberResponse
	if json.Unmarshal(response.Body, &body) != nil || body.Subscriber == nil {
		return SubscriberResponse{}, &APIError{Status: response.Status}
	}
	return body, nil
}

func FindSubscription(subscriber Subscriber, id string) (Match, bool) {
	match := Match{ProductID: id}
	if entitlement, ok := subscriber.Entitlements[id]; ok {
		match.ProductID, match.EntitlementID = entitlement.ProductID, id
	} else {
		for _, entitlementID := range subscriberKeys(subscriber.Entitlements, subscriber.entitlementOrder) {
			if subscriber.Entitlements[entitlementID].ProductID == id {
				match.EntitlementID = entitlementID
				break
			}
		}
	}
	sub, ok := subscriber.Subscriptions[match.ProductID]
	match.Subscription = sub
	return match, ok
}

func LatestSubscription(subscriber Subscriber) (Match, bool) {
	var latest Match
	found := false
	for _, id := range subscriberKeys(subscriber.Subscriptions, subscriber.subscriptionOrder) {
		candidate := subscriber.Subscriptions[id]
		expiry := EffectiveExpiry(candidate)
		if expiry.IsZero() || found && !expiry.After(EffectiveExpiry(latest.Subscription)) {
			continue
		}
		latest, found = FindSubscription(subscriber, id)
		if !found {
			latest = Match{ProductID: id, Subscription: candidate}
			found = true
		}
	}
	return latest, found
}

func date(value string) time.Time {
	result, err := time.Parse(time.RFC3339Nano, value)
	if err != nil {
		return time.Time{}
	}
	return result.UTC()
}

func EffectiveExpiry(sub Subscription) time.Time {
	end, grace := date(sub.ExpiresAt), date(sub.GraceUntil)
	if grace.After(end) {
		return grace
	}
	return end
}

func TransactionID(sub Subscription) string {
	var id string
	if json.Unmarshal(sub.Transaction, &id) == nil && validID(id) {
		return id
	}
	if raw := string(sub.Transaction); integerID.MatchString(raw) {
		return raw
	}
	return ""
}

func Active(sub Subscription, now time.Time) bool {
	return sub.RefundedAt == "" && EffectiveExpiry(sub).After(now)
}

func WillRenew(sub Subscription) bool { return sub.UnsubscribeAt == "" && sub.RefundedAt == "" }

func Status(sub Subscription, now time.Time) payments.SubscriptionStatus {
	switch {
	case sub.RefundedAt != "":
		return payments.Canceled
	case !Active(sub, now):
		return payments.Expired
	case sub.ResumeAt != "":
		return payments.Paused
	case sub.BillingIssue != "":
		return payments.PastDue
	case strings.EqualFold(sub.PeriodType, "trial"):
		return payments.Trialing
	default:
		return payments.Active
	}
}

func NormalizeSubscription(product string, sub Subscription, now time.Time) payments.Subscription {
	id := TransactionID(sub)
	if id == "" {
		id = product
	}
	status := Status(sub, now)
	canceled := date(sub.RefundedAt)
	if canceled.IsZero() {
		canceled = date(sub.UnsubscribeAt)
	}
	return payments.Subscription{
		Provider: "revenuecat", ID: id, ProductID: product, Status: status, Active: payments.IsActiveStatus(status),
		CurrentPeriodStart: millis(date(sub.PurchasedAt)), CurrentPeriodEnd: millis(EffectiveExpiry(sub)),
		WillRenew: WillRenew(sub), CanceledAt: millis(canceled),
	}
}

func millis(at time.Time) *int64 {
	if at.IsZero() {
		return nil
	}
	value := at.UnixMilli()
	return &value
}

func (p *Provider) VerifyPayment(ctx context.Context, proof payments.Proof) (payments.Verified, error) {
	if err := ctx.Err(); err != nil {
		return payments.Verified{}, err
	}
	if !identifiedBuyer(proof.BuyerRef) || !identifiedBuyer(proof.Receipt) || !validID(proof.ProductID) {
		return payments.Verified{}, payments.ErrInvalidProof
	}
	bound, err := p.resolve(ctx, proof.BuyerRef)
	if err != nil {
		return payments.Verified{}, err
	}
	if bound != proof.Receipt {
		return payments.Verified{}, payments.ErrInvalidProof
	}
	subscriber, err := p.GetSubscriber(ctx, bound)
	if err != nil {
		return payments.Verified{}, err
	}
	match, ok := FindSubscription(subscriber, proof.ProductID)
	sub := match.Subscription
	transaction := TransactionID(sub)
	if !ok || transaction == "" || sub.IsSandbox && !p.allowSandbox || !Active(sub, p.now()) {
		return payments.Verified{}, payments.ErrInvalidProof
	}
	customer := subscriber.OriginalUserID
	if customer == "" {
		customer = bound
	}
	if !validID(customer) {
		return payments.Verified{}, errors.New("RevenueCat returned an invalid subscriber identity")
	}
	expires, renews := EffectiveExpiry(sub), WillRenew(sub)
	data := map[string]any{"customerId": customer, "appUserId": bound, "subscription": sub}
	if match.EntitlementID != "" {
		data["entitlementId"] = match.EntitlementID
	}
	return payments.Verified{ProductID: match.ProductID, PriceID: match.EntitlementID, TransactionID: transaction,
		CustomerID: customer, BuyerRef: proof.BuyerRef, ExpiresAt: &expires, AutoRenews: &renews, Data: data}, nil
}

func identifiedBuyer(id string) bool {
	return validID(id) && !strings.HasPrefix(strings.TrimSpace(id), "$RCAnonymousID:")
}
