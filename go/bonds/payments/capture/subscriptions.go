package capture

import (
	"context"
	"math"
	"time"

	"github.com/molecule-dev/molecule/go/core/payments"
)

func (p *Provider) normalized(sub *Subscription) payments.Subscription {
	start, end := sub.PeriodStart.UnixMilli(), sub.PeriodEnd.UnixMilli()
	active := payments.IsActiveStatus(sub.Status) && p.now().Before(sub.PeriodEnd)
	result := payments.Subscription{Provider: p.Name(), ID: sub.ID, ProductID: sub.ProductID, Status: sub.Status,
		Active: active, CurrentPeriodStart: &start, CurrentPeriodEnd: &end, WillRenew: active && !sub.CancelAtPeriodEnd}
	if !sub.CanceledAt.IsZero() {
		canceled := sub.CanceledAt.UnixMilli()
		result.CanceledAt = &canceled
	}
	return result
}

func (p *Provider) Subscription(ctx context.Context, id string) (payments.Subscription, error) {
	if err := ctx.Err(); err != nil {
		return payments.Subscription{}, err
	}
	p.ledger.mu.Lock()
	defer p.ledger.mu.Unlock()
	if sub := p.subscription(id); sub != nil {
		return p.normalized(sub), nil
	}
	return payments.Subscription{}, ErrNotFound
}

func (p *Provider) CancelSubscription(ctx context.Context, id string) (payments.Subscription, error) {
	return p.ScheduleCancellation(ctx, id, "")
}

func (p *Provider) ScheduleCancellation(ctx context.Context, id, customerID string) (payments.Subscription, error) {
	if err := ctx.Err(); err != nil {
		return payments.Subscription{}, err
	}
	p.ledger.mu.Lock()
	defer p.ledger.mu.Unlock()
	sub := p.subscription(id)
	if sub == nil || customerID != "" && sub.CustomerID != customerID {
		return payments.Subscription{}, ErrNotFound
	}
	if sub.Status == payments.Canceled || sub.Status == payments.Expired {
		return payments.Subscription{}, payments.ErrSubscriptionEnded
	}
	sub.CancelAtPeriodEnd = true
	p.log("scheduleCancellation", id, "ok")
	return p.normalized(sub), nil
}

func (p *Provider) ChangeSubscription(ctx context.Context, input payments.SubscriptionChange) (payments.Subscription, error) {
	if err := ctx.Err(); err != nil {
		return payments.Subscription{}, err
	}
	price, found := p.price(input.PriceID)
	if !found || input.CustomerID == "" || input.Quantity < 0 || input.Quantity > 10000 {
		return payments.Subscription{}, payments.ErrInvalidProof
	}
	input.Quantity = max(1, input.Quantity)
	p.ledger.mu.Lock()
	defer p.ledger.mu.Unlock()
	sub := p.subscription(input.SubscriptionID)
	if sub == nil || sub.CustomerID != input.CustomerID {
		return payments.Subscription{}, ErrNotFound
	}
	prior, hash, err := p.operation("changeSubscription", input.IdempotencyKey, input)
	if err != nil {
		return payments.Subscription{}, err
	}
	if prior == "" {
		if sub.Status == payments.Canceled || sub.Status == payments.Expired {
			return payments.Subscription{}, payments.ErrSubscriptionEnded
		}
		if !payments.IsActiveStatus(sub.Status) || !p.now().Before(sub.PeriodEnd) {
			return payments.Subscription{}, ErrInvalidState
		}
		sub.ProductID, sub.PriceID, sub.Quantity = price.ProductID, input.PriceID, input.Quantity
		p.remember("changeSubscription", input.IdempotencyKey, sub.ID, hash)
		p.log("changeSubscription", sub.ID, "ok")
	}
	return p.normalized(sub), nil
}

func (p *Provider) RenewSubscription(id string) (Subscription, error) {
	return p.renew(id, payments.Active)
}

func (p *Provider) FailRenewal(id string) (Subscription, error) {
	return p.renew(id, payments.PastDue)
}

func (p *Provider) renew(id string, status payments.SubscriptionStatus) (Subscription, error) {
	p.ledger.mu.Lock()
	defer p.ledger.mu.Unlock()
	sub := p.subscription(id)
	if sub == nil {
		return Subscription{}, ErrNotFound
	}
	if sub.Status == payments.Canceled || sub.Status == payments.Expired ||
		status == payments.PastDue && !payments.IsActiveStatus(sub.Status) {
		return Subscription{}, ErrInvalidState
	}
	price, _ := p.price(sub.PriceID)
	sub.PeriodStart, sub.PeriodEnd, sub.Status = sub.PeriodEnd, intervalEnd(sub.PeriodEnd, price.Interval), status
	p.log("renewSubscription", id, string(status))
	return *sub, nil
}

type RefundInput struct {
	SubscriptionID, Reason string
	Amount                 *int64
	CancelSubscription     *bool
}

func (p *Provider) Refund(input RefundInput) (Refund, error) {
	p.ledger.mu.Lock()
	defer p.ledger.mu.Unlock()
	sub := p.subscription(input.SubscriptionID)
	if sub == nil {
		return Refund{}, ErrNotFound
	}
	price, _ := p.price(sub.PriceID)
	result := Refund{
		SubscriptionID: sub.ID, Amount: cloneAmount(input.Amount), Currency: price.Currency, Reason: input.Reason,
		CreatedAt: p.now(), CanceledSubscription: input.CancelSubscription == nil || *input.CancelSubscription,
	}
	if result.Currency == "" {
		result.Currency = "usd"
	}
	if result.Amount == nil && price.UnitAmount != nil {
		quantity := int64(sub.Quantity)
		if quantity < 1 || *price.UnitAmount > math.MaxInt64/quantity {
			return Refund{}, ErrInvalidState
		}
		amount := *price.UnitAmount * quantity
		result.Amount = &amount
	}
	if result.Amount != nil && *result.Amount < 0 {
		return Refund{}, ErrInvalidState
	}
	if result.CanceledSubscription && sub.Status != payments.Canceled {
		sub.Status, sub.CanceledAt, sub.CancelAtPeriodEnd = payments.Canceled, p.now().Truncate(time.Second), false
	}
	result.ID = p.ledger.next("re")
	p.ledger.records.Refunds = append(p.ledger.records.Refunds, result)
	result.Amount = cloneAmount(result.Amount)
	p.log("refund", result.ID, "ok")
	return result, nil
}
