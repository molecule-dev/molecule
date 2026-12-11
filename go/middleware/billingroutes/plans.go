package billingroutes

import (
	"errors"
	"strings"

	"github.com/molecule-dev/molecule/go/core/payments"
)

const DefaultProviderName = "stripe"

type writablePlans interface {
	payments.PlanService
	Register(...payments.Plan) error
}

func registerTiers(tiers *Tiers, provider string, plans writablePlans) error {
	if provider == "" {
		provider = DefaultProviderName
	}
	var newPlans []payments.Plan
	for _, tier := range tiers.ordered {
		if tier.StripePriceID == "" {
			continue
		}
		if existing, found := plans.FindByKey(tier.ID); found {
			if existing.Platform != provider {
				return errors.New("billing routes: tier provider conflicts with its existing payment plan")
			}
			mapped, matches := plans.FindByIdentifier(provider, tier.StripePriceID)
			if !matches || mapped.Key != tier.ID {
				return errors.New("billing routes: tier price is missing from its existing payment plan")
			}
			continue
		}
		period, cents := tier.PeriodAndPrice()
		if cents == 0 && tier.PriceYearly != nil && *tier.PriceYearly > 0 {
			period = "year"
		}
		autoRenews := cents > 0
		display := strings.TrimSuffix(strings.TrimSuffix(USD(cents, period), "/mo"), "/yr")
		if strings.Contains(display, ".") {
			display = strings.TrimSuffix(display, "0")
		}
		newPlans = append(newPlans, payments.Plan{Key: tier.ID, Platform: provider, ProductID: tier.StripePriceID,
			PriceIDs: []string{tier.StripePriceID}, Alias: tier.ID, Period: period, Price: display, AutoRenews: &autoRenews,
			Title: tier.Name, Description: strings.Join(tier.Features, ", "), Capabilities: map[string]bool{"premium": autoRenews}})
	}
	if len(newPlans) == 0 {
		return nil
	}
	return plans.Register(newPlans...)
}
