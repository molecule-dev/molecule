// Package billingroutes implements the billing API used by Molecule frontends.
package billingroutes

import (
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strings"
)

var ErrTier = errors.New("billing routes: invalid or unknown tier")

type Tier struct {
	ID, Name, StripePriceID   string
	PriceMonthly, PriceYearly *int64
	Features                  []string
	Limits                    json.RawMessage
}

type Tiers struct {
	ordered []Tier
	ranks   map[string]int
	prices  map[string]int
}

func DefineTiers(input ...Tier) (*Tiers, error) {
	if len(input) == 0 {
		return nil, fmt.Errorf("%w: at least one tier is required", ErrTier)
	}
	catalogue := &Tiers{ranks: make(map[string]int, len(input)), prices: make(map[string]int)}
	for i, tier := range input {
		if tier.ID == "" || tier.ID != strings.TrimSpace(tier.ID) || tier.Name == "" ||
			tier.PriceMonthly != nil && *tier.PriceMonthly < 0 || tier.PriceYearly != nil && *tier.PriceYearly < 0 {
			return nil, ErrTier
		}
		if _, exists := catalogue.ranks[tier.ID]; exists {
			return nil, fmt.Errorf("%w: duplicate tier ID", ErrTier)
		}
		if tier.StripePriceID != "" {
			if _, exists := catalogue.prices[tier.StripePriceID]; exists || tier.StripePriceID != strings.TrimSpace(tier.StripePriceID) {
				return nil, fmt.Errorf("%w: invalid or duplicate price ID", ErrTier)
			}
			catalogue.prices[tier.StripePriceID] = i
		}
		limits := strings.TrimSpace(string(tier.Limits))
		if limits == "" {
			tier.Limits = json.RawMessage("{}")
		} else if !strings.HasPrefix(limits, "{") || !json.Valid(tier.Limits) {
			return nil, fmt.Errorf("%w: a limits object is required", ErrTier)
		}
		catalogue.ranks[tier.ID] = i
		catalogue.ordered = append(catalogue.ordered, cloneTier(tier))
	}
	return catalogue, nil
}

func (t *Tiers) All() []Tier {
	result := make([]Tier, 0, len(t.ordered))
	for _, tier := range t.ordered {
		result = append(result, cloneTier(tier))
	}
	return result
}

func (t *Tiers) Get(id string) (Tier, bool) {
	i, found := t.ranks[id]
	if !found {
		return Tier{}, false
	}
	return cloneTier(t.ordered[i]), true
}

func (t *Tiers) Require(id string) (Tier, error) {
	tier, found := t.Get(id)
	if !found {
		return Tier{}, ErrTier
	}
	return tier, nil
}

func (t *Tiers) AtLeast(id, minimum string) bool {
	a, available := t.ranks[id]
	b, configured := t.ranks[minimum]
	return available && configured && a >= b
}

func (t *Tiers) ByPrice(price string) (Tier, bool) {
	i, found := t.prices[price]
	if !found {
		return Tier{}, false
	}
	return cloneTier(t.ordered[i]), true
}

func cloneTier(tier Tier) Tier {
	tier.Features, tier.Limits = slices.Clone(tier.Features), slices.Clone(tier.Limits)
	if tier.PriceMonthly != nil {
		value := *tier.PriceMonthly
		tier.PriceMonthly = &value
	}
	if tier.PriceYearly != nil {
		value := *tier.PriceYearly
		tier.PriceYearly = &value
	}
	return tier
}

func (tier Tier) PeriodAndPrice() (string, int64) {
	if tier.PriceMonthly != nil {
		return "month", *tier.PriceMonthly
	}
	if tier.PriceYearly != nil {
		return "year", *tier.PriceYearly
	}
	return "month", 0
}

func (tier Tier) isFree() bool {
	return (tier.PriceMonthly == nil || *tier.PriceMonthly == 0) && (tier.PriceYearly == nil || *tier.PriceYearly == 0)
}

func USD(cents int64, period string) string {
	if cents == 0 {
		return "$0"
	}
	suffix := "/mo"
	if period == "year" {
		suffix = "/yr"
	}
	if cents%100 == 0 {
		return fmt.Sprintf("$%d%s", cents/100, suffix)
	}
	return fmt.Sprintf("$%d.%02d%s", cents/100, cents%100, suffix)
}
