// Package capture is an isolated, stateful payment simulator for development and tests.
package capture

import (
	"fmt"
	"maps"
	"slices"
	"sync"
	"time"

	"github.com/molecule-dev/molecule/go/core/payments"
)

type Price struct {
	ProductID  string
	UnitAmount *int64
	Currency   string
	Interval   string
}

type Customer struct {
	ID, UserID string
	CreatedAt  time.Time
}

type CheckoutSession struct {
	payments.HostedSession
	CustomerID, UserID, PriceID, ProductID string
	CancelURL, Status, SubscriptionID      string
	Quantity                               int
	CreatedAt                              time.Time
}

type Subscription struct {
	ID, ItemID, CustomerID, UserID, PriceID, ProductID string
	Quantity                                           int
	Status                                             payments.SubscriptionStatus
	PeriodStart, PeriodEnd, CreatedAt, CanceledAt      time.Time
	CancelAtPeriodEnd                                  bool
}

type Setup struct {
	ID, CustomerID, Status, PaymentMethodID string
	Metadata                                map[string]string
	CreatedAt                               time.Time
}

type PaymentMethod struct {
	payments.Card
	CreatedAt time.Time
}

type PortalSession struct {
	payments.HostedSession
	CustomerID, UserID string
	CreatedAt          time.Time
}

type Refund struct {
	ID, SubscriptionID, Currency, Reason string
	Amount                               *int64
	CanceledSubscription                 bool
	CreatedAt                            time.Time
}

type WebhookEvent struct {
	ID, Type, RawBody, Signature string
	CreatedAt                    time.Time
}

type Delivery struct {
	ID, Type   string
	Verified   bool
	Result     *ParsedWebhookEvent
	ReceivedAt time.Time
}

type Operation struct {
	Method, Reference, Outcome string
	At                         time.Time
}

type Snapshot struct {
	Customers      []Customer
	Checkouts      []CheckoutSession
	Subscriptions  []Subscription
	Setups         []Setup
	PaymentMethods []PaymentMethod
	Refunds        []Refund
	PortalSessions []PortalSession
	WebhookEvents  []WebhookEvent
	Deliveries     []Delivery
	Operations     []Operation
}

type retry struct {
	id, fingerprint string
}

type Ledger struct {
	mu      sync.Mutex
	records Snapshot
	ids     map[string]int
	retries map[string]retry
}

func (l *Ledger) next(prefix string) string {
	if l.ids == nil {
		l.ids = make(map[string]int)
	}
	l.ids[prefix]++
	return fmt.Sprintf("%s_capture_%06d", prefix, l.ids[prefix])
}

func (l *Ledger) Snapshot() Snapshot {
	l.mu.Lock()
	defer l.mu.Unlock()
	result := Snapshot{
		Customers: slices.Clone(l.records.Customers), Checkouts: slices.Clone(l.records.Checkouts),
		Subscriptions: slices.Clone(l.records.Subscriptions), Setups: slices.Clone(l.records.Setups),
		PaymentMethods: slices.Clone(l.records.PaymentMethods), Refunds: slices.Clone(l.records.Refunds),
		PortalSessions: slices.Clone(l.records.PortalSessions), WebhookEvents: slices.Clone(l.records.WebhookEvents),
		Deliveries: slices.Clone(l.records.Deliveries), Operations: slices.Clone(l.records.Operations),
	}
	for index := range result.Setups {
		result.Setups[index].Metadata = maps.Clone(result.Setups[index].Metadata)
	}
	for index := range result.Refunds {
		result.Refunds[index].Amount = cloneAmount(result.Refunds[index].Amount)
	}
	for index := range result.Deliveries {
		result.Deliveries[index].Result = cloneParsedWebhookEvent(result.Deliveries[index].Result)
	}
	return result
}

func (l *Ledger) Clear() {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.records, l.ids, l.retries = Snapshot{}, nil, nil
}

func cloneAmount(amount *int64) *int64 {
	if amount == nil {
		return nil
	}
	copy := *amount
	return &copy
}

func cloneParsedWebhookEvent(event *ParsedWebhookEvent) *ParsedWebhookEvent {
	if event == nil {
		return nil
	}
	copied := *event
	if event.Subscription != nil {
		sub := *event.Subscription
		copied.Subscription = &sub
	}
	return &copied
}

func find[T any](items []T, id string, key func(T) string) *T {
	for index, item := range items {
		if key(item) == id {
			return &items[index]
		}
	}
	return nil
}
