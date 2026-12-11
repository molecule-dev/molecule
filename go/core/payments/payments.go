// Package payments defines portable subscription, checkout, and notification contracts.
package payments

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"time"
)

// Category is the payment provider bond category.
const Category = "payments"

var (
	ErrProviderConfig    = errors.New("payments: provider configuration is incomplete")
	ErrInvalidSignature  = errors.New("payments: webhook signature is invalid")
	ErrMethodMissing     = errors.New("payments: saved payment method does not exist")
	ErrInvalidProof      = errors.New("payments: payment could not be verified")
	ErrInvalidSetup      = errors.New("payments: provider returned an invalid setup intent")
	ErrSubscriptionEnded = errors.New("payments: subscription has ended")
)

// SubscriptionStatus is a normalized billing state.
type SubscriptionStatus string

const (
	Active   SubscriptionStatus = "active"
	Canceled SubscriptionStatus = "canceled"
	Expired  SubscriptionStatus = "expired"
	PastDue  SubscriptionStatus = "past_due"
	Trialing SubscriptionStatus = "trialing"
	Paused   SubscriptionStatus = "paused"
	Pending  SubscriptionStatus = "pending"
	Unknown  SubscriptionStatus = "unknown"
)

// Subscription represents paid access independently of the provider's raw model.
type Subscription struct {
	Provider           string             `json:"provider"`
	ID                 string             `json:"subscriptionId"`
	ProductID          string             `json:"productId"`
	Status             SubscriptionStatus `json:"status"`
	Active             bool               `json:"isActive"`
	CurrentPeriodStart *int64             `json:"currentPeriodStart,omitempty"`
	CurrentPeriodEnd   *int64             `json:"currentPeriodEnd,omitempty"`
	WillRenew          bool               `json:"willRenew"`
	CanceledAt         *int64             `json:"canceledAt,omitempty"`
}

// NormalizedSubscription represents the optional application-level verifier result.
type NormalizedSubscription struct {
	Subscription
	RawData json.RawMessage `json:"rawData"`
}

// NormalizedPurchase describes a one-time purchase observed by an application verifier.
type NormalizedPurchase struct {
	Provider     string          `json:"provider"`
	PurchaseID   string          `json:"purchaseId"`
	ProductID    string          `json:"productId"`
	Valid        bool            `json:"isValid"`
	PurchaseDate int64           `json:"purchaseDate"`
	RawData      json.RawMessage `json:"rawData"`
}

// AppSubscriptionVerifier is an optional two-argument app service.
// Deprecated: Bonded payment providers use Verifier with a single Proof value.
type AppSubscriptionVerifier interface {
	VerifySubscription(ctx context.Context, productID, token string) (*NormalizedSubscription, error)
}

// AppPurchaseVerifier is an optional app service for one-time purchases.
// Deprecated: Bonded payment providers use Verifier with a single Proof value.
type AppPurchaseVerifier interface {
	VerifyPurchase(ctx context.Context, productID, token string) (*NormalizedPurchase, error)
}

// Checkout requests a hosted purchase flow.
type Checkout struct {
	PriceID                 string
	Quantity                int
	SuccessURL, CancelURL   string
	CustomerID, ReferenceID string
	Metadata                map[string]string
	IdempotencyKey          string
}

// HostedSession contains a payment provider's hosted session destination.
type HostedSession struct {
	ID  string `json:"id"`
	URL string `json:"url"`
}

// SetupInput configures the optional preexisting customer and retry identity.
type SetupInput struct {
	CustomerID     string
	Metadata       map[string]string
	IdempotencyKey string
}

// SetupIntent holds a one-time saved-payment-method setup credential.
type SetupIntent struct {
	ID           string `json:"id"`
	CustomerID   string `json:"customerId"`
	ClientSecret string `json:"clientSecret"`
	LiveMode     bool   `json:"livemode"`
}

// Webhook represents a verified payment notification.
type Webhook struct {
	ID, Type string
	Created  time.Time
	Data     json.RawMessage
}

// SubscriptionProvider supports hosted subscription flows.
type SubscriptionProvider interface {
	CreateCheckout(context.Context, Checkout) (HostedSession, error)
	Portal(context.Context, string, string) (HostedSession, error)
	Subscription(context.Context, string) (Subscription, error)
	CancelSubscription(context.Context, string) (Subscription, error)
}

// SetupProvider accepts saved-payment-method setup requests.
type SetupProvider interface {
	CreateSetup(context.Context, SetupInput) (SetupIntent, error)
}

// CustomerInput provisions a provider-side billing identity using a stable retry key.
type CustomerInput struct {
	Metadata       map[string]string
	IdempotencyKey string
}

// Card describes the provider-confirmed metadata used for saved payment methods.
// Only the last four digits are returned by this contract.
type Card struct {
	ID         string
	CustomerID string
	Last4      string
	Brand      string
	ExpMonth   int64
	ExpYear    int64
}

// MethodProvider handles customer provisioning and saved payment methods.
type MethodProvider interface {
	SetupProvider
	CreateCustomer(context.Context, CustomerInput) (string, error)
	Card(context.Context, string) (Card, error)
	DetachCard(context.Context, string) error
}

type VerificationFlow string

const (
	HostedSubscription VerificationFlow = "subscription"
	StoreReceipt       VerificationFlow = "receipt"
)

// Proof contains an opaque provider identifier or a store receipt, never
// amounts or subscription state obtained from the client.
type Proof struct {
	Reference string
	Receipt   string
	ProductID string
	// BuyerRef comes from the authenticated request context, never from its payload.
	BuyerRef string
}

type Verified struct {
	ProductID     string
	PriceID       string
	TransactionID string
	CustomerID    string
	BuyerRef      string
	ViaCheckout   bool
	ExpiresAt     *time.Time
	AutoRenews    *bool
	// Data is trusted provider metadata for the server-side payment record.
	Data map[string]any `json:"-"`
}

// Verifier checks entitlement using the payment provider's authenticated API.
type Verifier interface {
	VerificationFlow() VerificationFlow
	VerifyPayment(context.Context, Proof) (Verified, error)
}

// ReceiptAcknowledger lets a store confirm delivery after the grant is durable.
type ReceiptAcknowledger interface {
	AcknowledgeReceipt(context.Context, Proof) error
}

type CheckoutProvider interface {
	CreateCheckout(context.Context, Checkout) (HostedSession, error)
}

type PortalProvider interface {
	Portal(context.Context, string, string) (HostedSession, error)
}

type CancellationProvider interface {
	CancelSubscription(context.Context, string) (Subscription, error)
}

type PeriodCancellationProvider interface {
	ScheduleCancellation(ctx context.Context, subscriptionID, customerID string) (Subscription, error)
}

// SubscriptionOwner binds a provider subscription to its application account.
type SubscriptionOwner struct {
	SubscriptionID, CustomerID, BuyerID string
}

type OwnedCancellationProvider interface {
	CancelOwnedSubscription(context.Context, SubscriptionOwner) (Subscription, error)
}

type SubscriptionChange struct {
	SubscriptionID, CustomerID, PriceID, IdempotencyKey string
	Quantity                                            int
}

type SubscriptionChangeProvider interface {
	ChangeSubscription(context.Context, SubscriptionChange) (Subscription, error)
}

// HostedSubscriptionChange scopes a plan change to an authenticated buyer.
type HostedSubscriptionChange struct {
	SubscriptionChange
	BuyerID string
}

// HostedSubscriptionResult returns the authoritative subscription when applied,
// or the buyer approval URL while the change is pending.
type HostedSubscriptionResult struct {
	Subscription Subscription
	CheckoutURL  string
}

type HostedSubscriptionChangeProvider interface {
	ChangeHostedSubscription(context.Context, HostedSubscriptionChange) (HostedSubscriptionResult, error)
}

type Notification struct {
	ID            string
	TransactionID string
	CustomerID    string
	ProductID     string
	PriceID       string
	OccurredAt    time.Time
	ExpiresAt     *time.Time
	AutoRenews    bool
	Status        SubscriptionStatus
	Revoked       bool
}

// NotificationVerifier authenticates the original request before returning a
// subscription lifecycle event. A zero value without an error is ignored.
type NotificationVerifier interface {
	VerifyNotification(context.Context, http.Header, []byte, time.Time) (Notification, error)
}
