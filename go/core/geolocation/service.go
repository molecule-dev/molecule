package geolocation

import (
	"context"
	"errors"

	"github.com/molecule-dev/molecule/go/infrastructure/bond"
)

var (
	ErrUnbonded     = errors.New("geolocation provider is not configured")
	ErrAutocomplete = errors.New("the bonded geolocation provider does not support autocomplete")
	ErrTimezone     = errors.New("the bonded geolocation provider does not support timezone lookups")
)

// Service resolves geolocation capabilities from an application's registry.
type Service struct{ registry *bond.Registry }

func New(registry *bond.Registry) *Service {
	if registry == nil {
		registry = new(bond.Registry)
	}
	return &Service{registry: registry}
}

func (s *Service) SetProvider(provider Provider) error {
	return bond.Replace(s.registry, Category, provider)
}

func (s *Service) GetProvider() (Provider, error) {
	if s.registry != nil {
		if provider, ok := bond.Get[Provider](s.registry, Category); ok {
			return provider, nil
		}
	}
	return nil, ErrUnbonded
}

func (s *Service) HasProvider() bool {
	_, err := s.GetProvider()
	return err == nil
}

func (s *Service) Geocode(ctx context.Context, address string) ([]Result, error) {
	provider, err := s.GetProvider()
	if err != nil {
		return nil, err
	}
	return provider.Geocode(ctx, address)
}

func (s *Service) ReverseGeocode(ctx context.Context, point Coordinates) ([]Result, error) {
	provider, err := s.GetProvider()
	if err != nil {
		return nil, err
	}
	return provider.ReverseGeocode(ctx, point)
}

func (s *Service) Distance(from, to Coordinates, unit DistanceUnit) (float64, error) {
	provider, err := s.GetProvider()
	if err != nil {
		return 0, err
	}
	return provider.Distance(from, to, unit)
}

func (s *Service) Autocomplete(ctx context.Context, query string, options AutocompleteOptions) ([]Suggestion, error) {
	provider, err := s.GetProvider()
	if err != nil {
		return nil, err
	}
	capability, ok := provider.(Autocompleter)
	if !ok {
		return nil, ErrAutocomplete
	}
	return capability.Autocomplete(ctx, query, options)
}

func (s *Service) Timezone(ctx context.Context, point Coordinates) (Timezone, error) {
	provider, err := s.GetProvider()
	if err != nil {
		return Timezone{}, err
	}
	capability, ok := provider.(TimezoneProvider)
	if !ok {
		return Timezone{}, ErrTimezone
	}
	return capability.Timezone(ctx, point)
}
