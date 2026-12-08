package stripe

import (
	"context"
	"errors"
	"net/http"
	"net/url"
	"slices"
	"strconv"

	"github.com/molecule-dev/molecule/go/core/payments"
)

type SubscriptionItemUpdate struct {
	ID, PriceID string
	Quantity    *int
}

type SubscriptionUpdate struct {
	SubscriptionID, CustomerID         string
	Items                              []SubscriptionItemUpdate
	CancelAtPeriodEnd                  *bool
	ProrationBehavior, PaymentBehavior string
	IdempotencyKey                     string
}

// UpdateSubscription replaces selected line items and scheduling settings on an owned subscription.
func (p *Provider) UpdateSubscription(ctx context.Context, update SubscriptionUpdate) (payments.Subscription, error) {
	if update.ProrationBehavior != "" && !slices.Contains([]string{"create_prorations", "always_invoice", "none"}, update.ProrationBehavior) ||
		update.PaymentBehavior != "" && !slices.Contains([]string{"allow_incomplete", "default_incomplete", "error_if_incomplete", "pending_if_incomplete"}, update.PaymentBehavior) {
		return payments.Subscription{}, errors.New("stripe: invalid subscription billing behavior")
	}
	if len(update.Items) > 0 && update.IdempotencyKey == "" {
		return payments.Subscription{}, errors.New("stripe: subscription item updates require an idempotency key")
	}
	state, err := p.ownedSubscription(ctx, update.SubscriptionID, update.CustomerID)
	if err != nil {
		return payments.Subscription{}, err
	}
	if state.Status == "canceled" || state.Status == "incomplete_expired" {
		return payments.Subscription{}, payments.ErrSubscriptionEnded
	}
	form := url.Values{}
	if update.CancelAtPeriodEnd != nil {
		form.Set("cancel_at_period_end", strconv.FormatBool(*update.CancelAtPeriodEnd))
	}
	items := make(map[string]bool, len(state.Items.Data))
	for _, item := range state.Items.Data {
		items[item.ID] = true
	}
	for i, item := range update.Items {
		if !items[item.ID] || !id(item.ID, "si_") || !id(item.PriceID, "price_") || item.Quantity != nil && *item.Quantity <= 0 {
			return payments.Subscription{}, payments.ErrInvalidProof
		}
		delete(items, item.ID)
		key := "items[" + strconv.Itoa(i) + "]"
		form.Set(key+"[id]", item.ID)
		form.Set(key+"[price]", item.PriceID)
		if item.Quantity != nil {
			form.Set(key+"[quantity]", strconv.Itoa(*item.Quantity))
		}
	}
	setValue(form, "proration_behavior", update.ProrationBehavior)
	setValue(form, "payment_behavior", update.PaymentBehavior)
	if len(form) == 0 {
		return normalize(state), nil
	}
	updated, err := p.send(ctx, http.MethodPost, "/v1/subscriptions/"+update.SubscriptionID, update.IdempotencyKey, form)
	if err != nil {
		return payments.Subscription{}, err
	}
	if updated.ID != update.SubscriptionID || updated.Customer != update.CustomerID {
		return payments.Subscription{}, payments.ErrInvalidProof
	}
	return normalize(updated), nil
}
