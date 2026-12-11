// Package payment supplies app-scoped billing plans and verified payment records.
package payment

import (
	"errors"
	"maps"
	"slices"
	"sync"
	"time"

	"github.com/molecule-dev/molecule/go/core/payments"
)

var _ payments.PlanService = (*Catalog)(nil)

type offer struct{ platform, identifier string }

type Catalog struct {
	mu    sync.RWMutex
	plans map[string]payments.Plan
	index map[offer]string
	keys  []string
}

func NewCatalog(custom ...payments.Plan) (*Catalog, error) {
	free := payments.Plan{
		Title:               "Free",
		TitleKey:            "payment.plan.free.title",
		Description:         "Certain features are limited. Upgrade your plan to unlock premium features.",
		DescriptionKey:      "payment.plan.free.description",
		ShortDescription:    "Limited features and usage.",
		ShortDescriptionKey: "payment.plan.free.shortDescription",
		Capabilities:        map[string]bool{"premium": false},
	}
	c := Catalog{plans: map[string]payments.Plan{"": free}}
	if err := c.Register(custom...); err != nil {
		return nil, err
	}
	return &c, nil
}

// Register publishes a whole replacement batch after its product and price
// identifiers have been validated together.
func (c *Catalog) Register(batch ...payments.Plan) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	plans, batchKeys := maps.Clone(c.plans), make(map[string]bool, len(batch))
	for _, plan := range batch {
		if batchKeys[plan.Key] || plan.Key == "" && (plan.Platform != "" || plan.ProductID != "" || len(plan.PriceIDs) > 0) ||
			plan.Key != "" && (plan.Platform == "" || plan.ProductID == "" && len(plan.PriceIDs) == 0) {
			return errors.New("payment: invalid plan key or provider identifiers")
		}
		if plan.Alias != "monthly" && plan.Alias != "yearly" {
			plan.Alias = ""
		}
		if plan.Period != "month" && plan.Period != "year" {
			plan.Period = ""
		}
		batchKeys[plan.Key], plans[plan.Key] = true, clonePlan(plan)
	}
	index := make(map[offer]string)
	for key, plan := range plans {
		for _, identity := range append(slices.Clone(plan.PriceIDs), plan.ProductID) {
			if identity == "" {
				continue
			}
			entry := offer{plan.Platform, identity}
			if other, exists := index[entry]; exists && other != key {
				return errors.New("payment: a provider billing identifier matches multiple plans")
			}
			index[entry] = key
		}
	}
	c.plans, c.index, c.keys = plans, index, slices.Sorted(maps.Keys(plans))
	return nil
}

func (c *Catalog) FindByKey(key string) (payments.Plan, bool) {
	c.mu.RLock()
	defer c.mu.RUnlock()
	plan, found := c.plans[key]
	return clonePlan(plan), found
}

func (c *Catalog) FindByIdentifier(platform, identifier string) (payments.Plan, bool) {
	c.mu.RLock()
	defer c.mu.RUnlock()
	key, found := c.index[offer{platform, identifier}]
	if !found {
		return payments.Plan{}, false
	}
	return clonePlan(c.plans[key]), true
}

// FindByProductID looks up a plan by platform product or price identifier across
// platforms in deterministic key order, matching planService.findPlanByProductId.
func (c *Catalog) FindByProductID(identifier string) (payments.Plan, bool) {
	if identifier == "" {
		return payments.Plan{}, false
	}
	c.mu.RLock()
	defer c.mu.RUnlock()
	for _, key := range c.keys {
		plan := c.plans[key]
		if (plan.ProductID != "" && plan.ProductID == identifier) || slices.Contains(plan.PriceIDs, identifier) {
			return clonePlan(plan), true
		}
	}
	return payments.Plan{}, false
}

func (c *Catalog) Default() payments.Plan {
	plan, _ := c.FindByKey("")
	return plan
}

func (c *Catalog) All() []payments.Plan {
	c.mu.RLock()
	defer c.mu.RUnlock()
	plans := make([]payments.Plan, 0, len(c.plans))
	for _, key := range c.keys {
		plans = append(plans, clonePlan(c.plans[key]))
	}
	return plans
}

func clonePlan(plan payments.Plan) payments.Plan {
	plan.PriceIDs, plan.Capabilities = slices.Clone(plan.PriceIDs), maps.Clone(plan.Capabilities)
	if plan.AutoRenews != nil {
		value := *plan.AutoRenews
		plan.AutoRenews = &value
	}
	return plan
}

// PeriodTime returns the original payment resource's plan duration in milliseconds.
func PeriodTime(period string, now time.Time) int64 {
	span := now.AddDate(1, 0, 0).Sub(now).Milliseconds()
	switch period {
	case "year":
		return span
	case "month":
		return (span + 6) / 12
	default:
		return 0
	}
}
