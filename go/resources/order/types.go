// Package order implements buyer-owned orders and authorized merchant transitions.
package order

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"slices"

	"github.com/molecule-dev/molecule/go/core/database"
)

type Status string

const (
	Pending    Status = "pending"
	Confirmed  Status = "confirmed"
	Processing Status = "processing"
	Shipped    Status = "shipped"
	Delivered  Status = "delivered"
	Cancelled  Status = "cancelled"
	Refunded   Status = "refunded"
)

// MaxOrderCents is the largest monetary amount, in hundredths, supported by the order schema.
const MaxOrderCents int64 = 999_999_999_999

var allStatuses = []Status{Pending, Confirmed, Processing, Shipped, Delivered, Cancelled, Refunded}

var transitions = map[Status][]Status{
	Pending: {Confirmed, Cancelled}, Confirmed: {Processing, Cancelled}, Processing: {Shipped, Cancelled},
	Shipped: {Delivered}, Delivered: {Refunded}, Cancelled: {}, Refunded: {},
}

var buyerTransitions = map[Status][]Status{
	Pending: {Cancelled}, Confirmed: {}, Processing: {}, Shipped: {}, Delivered: {}, Cancelled: {}, Refunded: {},
}

// Statuses returns all valid order statuses in lifecycle order.
func Statuses() []Status { return slices.Clone(allStatuses) }

// AllowedTransitions returns the valid next statuses from the given status.
func AllowedTransitions(from Status) []Status { return slices.Clone(transitions[from]) }

// BuyerAllowedTransitions returns the transitions an order owner (buyer) may perform directly.
func BuyerAllowedTransitions(from Status) []Status { return slices.Clone(buyerTransitions[from]) }

// CanTransition reports whether moving directly from `from` to `to` is a valid lifecycle transition.
func CanTransition(from, to Status) bool { return slices.Contains(transitions[from], to) }

var (
	ErrUnauthorized   = errors.New("order: authentication required")
	ErrForbidden      = errors.New("order: order belongs to another buyer")
	ErrMerchant       = errors.New("order: merchant authorization required")
	ErrNotFound       = errors.New("order: order not found")
	ErrItemsRequired  = errors.New("order: at least one item is required")
	ErrInvalidItem    = errors.New("order: invalid item")
	ErrInvalidAmounts = errors.New("order: invalid monetary amounts")
	ErrUnknownProduct = errors.New("order: product unavailable")
	ErrInvalidStatus  = errors.New("order: invalid status")
	ErrInvalidRefund  = errors.New("order: invalid refund amount")
)

type TransitionError struct{ From, To Status }

func (e *TransitionError) Error() string {
	return fmt.Sprintf("order: cannot transition from %q to %q", e.From, e.To)
}

type Address struct {
	Line1      string `json:"line1"`
	Line2      string `json:"line2,omitempty"`
	City       string `json:"city"`
	State      string `json:"state,omitempty"`
	PostalCode string `json:"postalCode"`
	Country    string `json:"country"`
}

type Item struct {
	ID        string  `json:"id"`
	ProductID string  `json:"productId"`
	VariantID *string `json:"variantId,omitempty"`
	Name      string  `json:"name"`
	Price     float64 `json:"price"`
	Quantity  int64   `json:"quantity"`
	Image     *string `json:"image,omitempty"`
}

type Order struct {
	ID              string   `json:"id"`
	UserID          string   `json:"userId"`
	Status          Status   `json:"status"`
	Items           []Item   `json:"items"`
	Subtotal        float64  `json:"subtotal"`
	Tax             float64  `json:"tax"`
	Shipping        float64  `json:"shipping"`
	Discount        float64  `json:"discount"`
	Total           float64  `json:"total"`
	ShippingAddress *Address `json:"shippingAddress,omitempty"`
	BillingAddress  *Address `json:"billingAddress,omitempty"`
	PaymentID       *string  `json:"paymentId,omitempty"`
	Notes           *string  `json:"notes,omitempty"`
	CreatedAt       string   `json:"createdAt"`
	UpdatedAt       string   `json:"updatedAt"`
}

type LineInput struct {
	ProductID string          `json:"productId"`
	VariantID *string         `json:"variantId"`
	Name      string          `json:"name"`
	Price     json.RawMessage `json:"price"`
	Quantity  int64           `json:"quantity"`
}

type CreateInput struct {
	Items           []LineInput     `json:"items"`
	ShippingAddress *Address        `json:"shippingAddress"`
	BillingAddress  *Address        `json:"billingAddress"`
	PaymentID       *string         `json:"paymentId"`
	Notes           *string         `json:"notes"`
	Tax             json.RawMessage `json:"tax"`
	Shipping        json.RawMessage `json:"shipping"`
	Discount        json.RawMessage `json:"discount"`
}

type Page struct {
	Data  []Order `json:"data"`
	Total int64   `json:"total"`
	Page  int     `json:"page"`
	Limit int     `json:"limit"`
}

type Event struct {
	ID        string          `json:"id"`
	OrderID   string          `json:"orderId"`
	Status    Status          `json:"status"`
	Metadata  json.RawMessage `json:"metadata,omitempty"`
	CreatedAt string          `json:"createdAt"`
}

type Refund struct {
	OrderID    string  `json:"orderId"`
	Amount     float64 `json:"amount"`
	Status     Status  `json:"status"`
	RefundedAt string  `json:"refundedAt"`
}

// Quote contains authoritative catalog data. UnitHundredths is the number of
// hundredths of the number written to the order's price field.
type Quote struct {
	Name           string
	UnitHundredths int64
	Image          *string
}

type PriceResolver func(context.Context, database.DataStore, string, *string) (Quote, error)

// Terms are the app-calculated amounts added to an order and an optional
// payment reference verified by the app. Monetary values use hundredths.
type Terms struct {
	Tax, Shipping, Discount int64
	PaymentID               *string
}

type TermsInput struct {
	BuyerID                         string
	Subtotal                        int64
	Items                           []Item
	ShippingAddress, BillingAddress *Address
	PaymentReference                *string
}

type TermsResolver func(context.Context, database.DataStore, TermsInput) (Terms, error)

// MerchantAuthorizer controls transitions beyond the buyer's pending cancellation.
type MerchantAuthorizer func(ctx context.Context, actor, orderID, buyerID string) bool

// OrderRow is the persisted order at the moment a lifecycle change is authorized.
// Amounts are represented in hundredths of the order's stored currency unit.
type OrderRow struct {
	ID, UserID                               string
	Status                                   Status
	Subtotal, Tax, Shipping, Discount, Total int64
	ShippingAddressJSON, BillingAddressJSON  *string
	PaymentID, Notes                         *string
	CreatedAt, UpdatedAt                     string
}

// LifecycleChange carries the authenticated actor and proposed change.
type LifecycleChange struct {
	ActorID string
	Order   OrderRow
	Next    Status
}

// LifecyclePolicy is called within the order transaction before a merchant
// update. A false result denies the update and an error aborts it.
type LifecyclePolicy func(context.Context, LifecycleChange) (bool, error)
