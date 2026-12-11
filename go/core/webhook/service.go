package webhook

import (
	"context"
	"errors"
	"fmt"

	"github.com/molecule-dev/molecule/go/infrastructure/bond"
)

var ErrProvider = errors.New("webhook: configure an application delivery provider")

func SetProvider(registry *bond.Registry, provider Provider) error {
	return bond.Bind(registry, Category, provider)
}

func GetProvider(registry *bond.Registry) (Provider, error) {
	provider, err := bond.RequireSingleton[Provider](registry, Category)
	if err != nil {
		return nil, fmt.Errorf("%w: %w", ErrProvider, err)
	}
	return provider, nil
}

func HasProvider(registry *bond.Registry) bool {
	_, ok := bond.GetSingleton[Provider](registry, Category)
	return ok
}

// Service resolves the current app's delivery provider for each operation.
type Service struct{ registry *bond.Registry }

var _ Provider = Service{}

func NewService(registry *bond.Registry) Service { return Service{registry: registry} }

func (s Service) Register(ctx context.Context, endpoint string, events []string, options Options) (Registration, error) {
	provider, err := GetProvider(s.registry)
	if err != nil {
		return Registration{}, err
	}
	return provider.Register(ctx, endpoint, events, options)
}

func (s Service) Unregister(ctx context.Context, id string) error {
	provider, err := GetProvider(s.registry)
	if err != nil {
		return err
	}
	return provider.Unregister(ctx, id)
}

func (s Service) Dispatch(ctx context.Context, event string, payload any) ([]Result, error) {
	provider, err := GetProvider(s.registry)
	if err != nil {
		return nil, err
	}
	result, err := provider.Dispatch(ctx, event, payload)
	if err == nil && result == nil {
		result = []Result{}
	}
	return result, err
}

func (s Service) List(ctx context.Context) ([]Registration, error) {
	provider, err := GetProvider(s.registry)
	if err != nil {
		return nil, err
	}
	result, err := provider.List(ctx)
	if err == nil && result == nil {
		result = []Registration{}
	}
	return result, err
}

func (s Service) GetDeliveryLog(ctx context.Context, id string, page Page) ([]Delivery, error) {
	provider, err := GetProvider(s.registry)
	if err != nil {
		return nil, err
	}
	result, err := provider.GetDeliveryLog(ctx, id, page)
	if err == nil && result == nil {
		result = []Delivery{}
	}
	return result, err
}

func (s Service) Retry(ctx context.Context, id string) (Result, error) {
	provider, err := GetProvider(s.registry)
	if err != nil {
		return Result{}, err
	}
	return provider.Retry(ctx, id)
}
