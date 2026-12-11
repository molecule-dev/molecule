package entitlements

import (
	"errors"
	"fmt"

	"github.com/molecule-dev/molecule/go/infrastructure/bond"
)

var ErrProvider = errors.New("entitlements: configure the application's typed tier registry")
var ErrPlanCache = errors.New("entitlements: configure the application's plan cache")

func SetProvider[Limits any](registry *bond.Registry, tiers *Registry[Limits]) error {
	return bond.Bind(registry, Category, tiers)
}

func GetProvider[Limits any](registry *bond.Registry) (*Registry[Limits], error) {
	tiers, err := bond.RequireSingleton[*Registry[Limits]](registry, Category)
	if err != nil {
		return nil, fmt.Errorf("%w: %w", ErrProvider, err)
	}
	return tiers, nil
}

func HasProvider[Limits any](registry *bond.Registry) bool {
	_, found := bond.GetSingleton[*Registry[Limits]](registry, Category)
	return found
}

func SetPlanCache(registry *bond.Registry, cache *PlanCache) error {
	return bond.Bind(registry, PlanCacheCategory, cache)
}

func GetPlanCache(registry *bond.Registry) (*PlanCache, error) {
	cache, err := bond.RequireSingleton[*PlanCache](registry, PlanCacheCategory)
	if err != nil {
		return nil, fmt.Errorf("%w: %w", ErrPlanCache, err)
	}
	return cache, nil
}

// NewBoundGate constructs the application's entitlement middleware with the
// same plan cache invalidated by billing and account changes.
func NewBoundGate[Limits any](registry *bond.Registry, subject Subject) (*Gate[Limits], error) {
	tiers, err := GetProvider[Limits](registry)
	if err != nil {
		return nil, err
	}
	cache, err := GetPlanCache(registry)
	if err != nil {
		return nil, err
	}
	return NewGate(tiers, cache, subject)
}
