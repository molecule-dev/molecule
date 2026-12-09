package capture

import (
	"context"
	"time"

	"github.com/molecule-dev/molecule/go/core/payments"
)

const checkoutReuseWindow = 5 * time.Minute

// UserSubscriptionUpdate describes a change requested by an authenticated user.
type UserSubscriptionUpdate struct {
	UserID, NewProductID string
	Quantity             int
}

type UserSubscriptionState struct {
	ExpiresAt  string `json:"expiresAt"`
	AutoRenews bool   `json:"autoRenews"`
}

// UserSubscriptionResult reports an in-place change or a checkout destination.
type UserSubscriptionResult struct {
	Updated      bool                   `json:"updated"`
	CheckoutURL  string                 `json:"checkoutUrl,omitempty"`
	Subscription *UserSubscriptionState `json:"subscription,omitempty"`
}

// UpdateUserSubscription changes a paid user's plan, or creates the user's checkout.
func (p *Provider) UpdateUserSubscription(ctx context.Context, input UserSubscriptionUpdate) (UserSubscriptionResult, error) {
	if err := ctx.Err(); err != nil {
		return UserSubscriptionResult{}, err
	}
	price, found := p.price(input.NewProductID)
	if !found || input.UserID == "" || input.Quantity > 10_000 {
		return UserSubscriptionResult{}, nil
	}
	quantity := max(1, input.Quantity)
	p.ledger.mu.Lock()
	defer p.ledger.mu.Unlock()
	if previous := p.latestSubscriptionForUser(input.UserID); previous != nil {
		switch previous.Status {
		case payments.Active, payments.Trialing:
			if !p.now().Before(previous.PeriodEnd) {
				return UserSubscriptionResult{}, nil
			}
			previous.PriceID, previous.ProductID, previous.Quantity = input.NewProductID, price.ProductID, quantity
			p.log("updateSubscription", previous.ID, "ok")
			return UserSubscriptionResult{Updated: true, Subscription: &UserSubscriptionState{
				ExpiresAt: previous.PeriodEnd.UTC().Format("2006-01-02T15:04:05.000Z"), AutoRenews: !previous.CancelAtPeriodEnd,
			}}, nil
		case payments.Canceled, payments.Expired:
			// The previous subscription no longer grants access. Start checkout again.
		default:
			return UserSubscriptionResult{}, nil
		}
	}
	for _, session := range p.ledger.records.Checkouts {
		if session.Status == "open" && session.UserID == input.UserID && session.PriceID == input.NewProductID &&
			session.Quantity == quantity && p.now().Sub(session.CreatedAt) < checkoutReuseWindow {
			p.log("updateSubscription", session.ID, "ok")
			return UserSubscriptionResult{CheckoutURL: session.URL}, nil
		}
	}
	redirects, err := p.config.Redirects.Checkout(p.Name(), SessionPlaceholder)
	if err != nil {
		return UserSubscriptionResult{}, err
	}
	session, err := p.checkout(payments.Checkout{PriceID: input.NewProductID, ReferenceID: input.UserID, Quantity: quantity,
		SuccessURL: redirects.SuccessURL, CancelURL: redirects.CancelURL}, price)
	if err != nil {
		return UserSubscriptionResult{}, err
	}
	p.log("updateSubscription", session.ID, "ok")
	return UserSubscriptionResult{CheckoutURL: session.URL}, nil
}

// CancelUserSubscription schedules cancellation without removing paid access.
func (p *Provider) CancelUserSubscription(ctx context.Context, userID string) (bool, error) {
	if err := ctx.Err(); err != nil {
		return false, err
	}
	p.ledger.mu.Lock()
	defer p.ledger.mu.Unlock()
	sub := p.latestSubscriptionForUser(userID)
	if sub == nil || sub.Status == payments.Canceled || sub.Status == payments.Expired {
		return false, nil
	}
	sub.CancelAtPeriodEnd = true
	p.log("cancelSubscription", sub.ID, "ok")
	return true, nil
}

// CreateUserPortal resolves a portal by its owner without creating a customer.
func (p *Provider) CreateUserPortal(ctx context.Context, userID, destination string) (*payments.HostedSession, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	p.ledger.mu.Lock()
	defer p.ledger.mu.Unlock()
	customer := p.customerForUser(userID)
	if customer == nil {
		return nil, nil
	}
	result, err := p.portal(customer, destination)
	if err != nil {
		return nil, err
	}
	return &result, nil
}

func (p *Provider) customerForUser(userID string) *Customer {
	if userID == "" {
		return nil
	}
	return find(p.ledger.records.Customers, userID, func(customer Customer) string { return customer.UserID })
}

func (p *Provider) latestSubscriptionForUser(userID string) *Subscription {
	if userID == "" {
		return nil
	}
	for i := len(p.ledger.records.Subscriptions) - 1; i >= 0; i-- {
		if latest := p.ledger.records.Subscriptions[i]; latest.UserID == userID {
			return p.subscription(latest.ID)
		}
	}
	return nil
}
