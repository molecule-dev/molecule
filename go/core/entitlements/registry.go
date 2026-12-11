// Package entitlements resolves subscription tiers and their app-specific limits.
package entitlements

import (
	"errors"
	"slices"
)

const Category = "entitlements"

type Tier[Limits any] struct {
	PlanKey  string `json:"planKey"`
	Category string `json:"category"`
	Name     string `json:"name"`
	Limits   Limits `json:"limits"`
}

type Config[Limits any] struct {
	Tiers         []Tier[Limits]
	DefaultPlan   string
	CategoryOrder []string
	// CloneLimits copies mutable limits. Structs made of value fields can omit it.
	CloneLimits func(Limits) Limits
}

type Registry[Limits any] struct {
	plans      map[string]Tier[Limits]
	tiers      []Tier[Limits]
	categories []string
	ranks      map[string]int
	fallback   string
	clone      func(Limits) Limits
}

func DefineTiers[Limits any](cfg Config[Limits]) (*Registry[Limits], error) {
	r := Registry[Limits]{plans: make(map[string]Tier[Limits], len(cfg.Tiers)), tiers: make([]Tier[Limits], 0, len(cfg.Tiers)),
		categories: slices.Clone(cfg.CategoryOrder), ranks: make(map[string]int, len(cfg.CategoryOrder)), fallback: cfg.DefaultPlan, clone: cfg.CloneLimits}
	for rank, category := range r.categories {
		if _, duplicate := r.ranks[category]; duplicate || category == "" {
			return nil, errors.New("entitlements: categories must be nonempty and unique")
		}
		r.ranks[category] = rank
	}
	for _, tier := range cfg.Tiers {
		if tier.PlanKey == "" && cfg.DefaultPlan != "" {
			return nil, errors.New("entitlements: an empty plan key is reserved for the default tier")
		}
		if _, known := r.ranks[tier.Category]; !known {
			return nil, errors.New("entitlements: tier category is missing from the upgrade order")
		}
		if _, duplicate := r.plans[tier.PlanKey]; duplicate {
			return nil, errors.New("entitlements: tier plan keys must be unique")
		}
		tier = r.copy(tier)
		r.plans[tier.PlanKey] = tier
		r.tiers = append(r.tiers, tier)
	}
	if _, found := r.plans[cfg.DefaultPlan]; !found {
		return nil, errors.New("entitlements: a default tier is required")
	}
	return &r, nil
}

func (r *Registry[Limits]) Find(plan string) Tier[Limits] {
	if found, ok := r.plans[plan]; ok {
		return r.copy(found)
	}
	return r.Default()
}

func (r *Registry[Limits]) Default() Tier[Limits] { return r.copy(r.plans[r.fallback]) }

func (r *Registry[Limits]) All() []Tier[Limits] {
	tiers := make([]Tier[Limits], 0, len(r.tiers))
	for _, tier := range r.tiers {
		tiers = append(tiers, r.copy(tier))
	}
	return tiers
}

func (r *Registry[Limits]) Rank(category string) (int, bool) {
	rank, ok := r.ranks[category]
	return rank, ok
}

func (r *Registry[Limits]) Next(category string) (string, bool) {
	if rank, ok := r.Rank(category); ok && rank+1 < len(r.categories) {
		return r.categories[rank+1], true
	}
	return "", false
}

func (r *Registry[Limits]) copy(tier Tier[Limits]) Tier[Limits] {
	if r.clone != nil {
		tier.Limits = r.clone(tier.Limits)
	}
	return tier
}
