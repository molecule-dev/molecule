package app

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/molecule-dev/molecule/go/core/payments"
	"github.com/molecule-dev/molecule/go/infrastructure/bond"
	"github.com/molecule-dev/molecule/go/internal/resourcewire"
	"github.com/molecule-dev/molecule/go/middleware/billingroutes"
)

func (h handlers) newBillingRoutes(cfg Config) (http.Handler, error) {
	platform, native, err := selectBillingProvider(h.billing.registry, cfg.BillingRouteProvider)
	if err != nil {
		return nil, err
	}
	if err := h.registerBillingTiers(cfg.BillingTiers, platform); err != nil {
		return nil, err
	}
	return billingroutes.New(billingroutes.Config{
		Tiers: cfg.BillingTiers, Provider: h.billingRouteProvider(platform, native),
		ResolveUser: func(r *http.Request) string {
			viewer, ok := h.auth.authenticate(r)
			if !ok {
				return ""
			}
			return viewer.UserID
		},
		UserPlan: func(ctx context.Context, user string) (billingroutes.PlanState, error) {
			row, err := h.billing.store.FindByID(ctx, "users", user)
			state := billingroutes.PlanState{Key: resourcewire.ID(row["planKey"])}
			if row["planExpiresAt"] != nil {
				expires, _ := time.Parse(time.RFC3339Nano, resourcewire.Time(row["planExpiresAt"]))
				state.ExpiresAt = &expires
			}
			return state, err
		},
		Plans: h.billing.catalog, Redirects: h.billing.redirects, Clock: h.clock,
	})
}

func selectBillingProvider(registry *bond.Registry, configured string) (string, payments.Verifier, error) {
	if configured != "" {
		if !billingProviderName.MatchString(configured) {
			return "", nil, errors.New("app: invalid billing route provider name")
		}
		provider, _ := bond.GetNamed[payments.Verifier](registry, payments.Category, configured)
		return configured, provider, nil
	}
	bonded, err := bond.NamedList[any](registry, payments.Category)
	if err != nil {
		return "", nil, err
	}
	var eligible, checkout []bond.NamedProvider[payments.Verifier]
	for _, entry := range bonded {
		if p, ok := entry.Provider.(payments.Verifier); ok {
			item := bond.NamedProvider[payments.Verifier]{Name: entry.Name, Provider: p}
			eligible = append(eligible, item)
			if _, ok := p.(payments.CheckoutProvider); ok {
				checkout = append(checkout, item)
			}
		}
	}
	for _, options := range [][]bond.NamedProvider[payments.Verifier]{checkout, eligible} {
		if len(options) == 1 {
			return options[0].Name, options[0].Provider, nil
		}
		for _, item := range options {
			if item.Name == "stripe" {
				return item.Name, item.Provider, nil
			}
		}
	}
	return "stripe", nil, nil
}

func (h handlers) registerBillingTiers(tiers *billingroutes.Tiers, platform string) error {
	var newPlans []payments.Plan
	for _, tier := range tiers.All() {
		if tier.StripePriceID == "" {
			continue
		}
		if existing, found := h.billing.catalog.FindByKey(tier.ID); found {
			if existing.Platform != platform {
				return errors.New("app: billing tier provider conflicts with its existing payment plan")
			}
			mapped, matches := h.billing.catalog.FindByIdentifier(platform, tier.StripePriceID)
			if !matches || mapped.Key != tier.ID {
				return errors.New("app: billing tier price is missing from its existing payment plan")
			}
			continue
		}
		period, cents := tier.PeriodAndPrice()
		autoRenews := cents > 0
		display := strings.TrimSuffix(strings.TrimSuffix(billingroutes.USD(cents, period), "/mo"), "/yr")
		newPlans = append(newPlans, payments.Plan{Key: tier.ID, Platform: platform, ProductID: tier.StripePriceID,
			PriceIDs: []string{tier.StripePriceID}, Period: period, Price: display, AutoRenews: &autoRenews,
			Title: tier.Name, Description: strings.Join(tier.Features, ", "), Capabilities: map[string]bool{"premium": autoRenews}})
	}
	return h.billing.catalog.Register(newPlans...)
}

func (h handlers) billingRouteProvider(platform string, native payments.Verifier) *billingroutes.Provider {
	if native == nil {
		return nil
	}
	billing := &billingroutes.Provider{}
	if checkout, ok := native.(payments.CheckoutProvider); ok {
		billing.UpdateSubscription = func(ctx context.Context, user, price string) (billingroutes.SubscriptionUpdate, error) {
			if _, found := h.billing.catalog.FindByIdentifier(platform, price); !found {
				return billingroutes.SubscriptionUpdate{}, payments.ErrInvalidProof
			}
			return h.billingRouteCheckout(ctx, native, checkout, platform, user, price)
		}
	}
	if canceller, ok := native.(payments.PeriodCancellationProvider); ok {
		billing.CancelSubscription = func(ctx context.Context, user string) (bool, error) {
			record, err := h.billing.ledger.FindByUser(ctx, user, platform)
			if err != nil || record == nil || record.TransactionID == "" || savedCustomer(record) == "" {
				return false, err
			}
			value, err := canceller.ScheduleCancellation(ctx, record.TransactionID, savedCustomer(record))
			if errors.Is(err, payments.ErrSubscriptionEnded) {
				return false, nil
			}
			return err == nil && value.ID == record.TransactionID && !value.WillRenew, err
		}
	}
	if portal, ok := native.(payments.PortalProvider); ok {
		billing.Portal = func(ctx context.Context, user, returnURL string) (string, error) {
			record, err := h.billing.ledger.FindByUser(ctx, user, platform)
			if err != nil || savedCustomer(record) == "" {
				return "", err
			}
			session, err := portal.Portal(ctx, savedCustomer(record), returnURL)
			return session.URL, err
		}
	}
	return billing
}

func (h handlers) billingRouteCheckout(ctx context.Context, native payments.Verifier, checkout payments.CheckoutProvider, platform, user, price string) (billingroutes.SubscriptionUpdate, error) {
	var result billingroutes.SubscriptionUpdate
	record, err := h.billing.ledger.FindByUser(ctx, user, platform)
	if err != nil {
		return result, err
	}
	window := strconv.FormatInt(h.clock().Unix()/300, 10)
	if record != nil && record.TransactionID != "" {
		changer, ok := native.(payments.SubscriptionChangeProvider)
		if !ok || savedCustomer(record) == "" {
			return result, payments.ErrInvalidProof
		}
		updated, err := changer.ChangeSubscription(ctx, payments.SubscriptionChange{SubscriptionID: record.TransactionID,
			CustomerID: savedCustomer(record), PriceID: price, Quantity: 1,
			IdempotencyKey: billingKey("change", platform, user, record.TransactionID, price, window)})
		if err == nil {
			state := &billingroutes.SubscriptionState{AutoRenews: updated.WillRenew}
			if updated.CurrentPeriodEnd != nil {
				state.ExpiresAt = resourcewire.Time(time.UnixMilli(*updated.CurrentPeriodEnd))
			}
			return billingroutes.SubscriptionUpdate{Updated: true, Subscription: state}, nil
		}
		if !errors.Is(err, payments.ErrSubscriptionEnded) {
			return result, err
		}
	}
	var placeholder string
	if platform == "stripe" {
		placeholder = "{CHECKOUT_SESSION_ID}"
	}
	targets, err := h.billing.redirects.Checkout(platform, placeholder)
	if err != nil {
		return result, err
	}
	hosted, err := checkout.CreateCheckout(ctx, payments.Checkout{PriceID: price, Quantity: 1, CustomerID: savedCustomer(record), ReferenceID: user,
		SuccessURL: targets.SuccessURL, CancelURL: targets.CancelURL, Metadata: map[string]string{"go-user-id": "go-" + user}, IdempotencyKey: billingKey("checkout", platform, user, price, window)})
	return billingroutes.SubscriptionUpdate{CheckoutURL: hosted.URL}, err
}

func billingKey(parts ...string) string {
	digest := sha256.Sum256([]byte(strings.Join(parts, "\x00")))
	return fmt.Sprintf("go-billing-%s", hex.EncodeToString(digest[:]))
}
