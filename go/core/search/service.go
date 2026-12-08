package search

import (
	"context"
	"errors"
	"fmt"

	"github.com/molecule-dev/molecule/go/infrastructure/bond"
)

var ErrProvider = errors.New("search: configure an application search provider")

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

// Service dispatches each operation to the current provider in its registry.
type Service struct{ registry *bond.Registry }

var _ Provider = Service{}

func NewService(registry *bond.Registry) Service { return Service{registry: registry} }

func (s Service) CreateIndex(ctx context.Context, name string, schema Schema) error {
	provider, err := GetProvider(s.registry)
	if err != nil {
		return err
	}
	return provider.CreateIndex(ctx, name, schema)
}

func (s Service) DeleteIndex(ctx context.Context, name string) error {
	provider, err := GetProvider(s.registry)
	if err != nil {
		return err
	}
	return provider.DeleteIndex(ctx, name)
}

func (s Service) Index(ctx context.Context, name string, document Document) error {
	provider, err := GetProvider(s.registry)
	if err != nil {
		return err
	}
	return provider.Index(ctx, name, document)
}

func (s Service) BulkIndex(ctx context.Context, name string, documents []Document) (BulkResult, error) {
	provider, err := GetProvider(s.registry)
	if err != nil {
		return BulkResult{}, err
	}
	result, err := provider.BulkIndex(ctx, name, documents)
	if err == nil && result.Errors == nil {
		result.Errors = map[string]string{}
	}
	return result, err
}

func (s Service) Search(ctx context.Context, name string, query Query) (Result, error) {
	provider, err := GetProvider(s.registry)
	if err != nil {
		return Result{}, err
	}
	result, err := provider.Search(ctx, name, query)
	if err == nil && result.Hits == nil {
		result.Hits = []Hit{}
	}
	return result, err
}

func (s Service) Delete(ctx context.Context, name, id string) error {
	provider, err := GetProvider(s.registry)
	if err != nil {
		return err
	}
	return provider.Delete(ctx, name, id)
}

func (s Service) Suggest(ctx context.Context, name, text string, options SuggestOptions) ([]Suggestion, error) {
	provider, err := GetProvider(s.registry)
	if err != nil {
		return nil, err
	}
	suggestions, err := provider.Suggest(ctx, name, text, options)
	if err == nil && suggestions == nil {
		suggestions = []Suggestion{}
	}
	return suggestions, err
}

func (s Service) Get(ctx context.Context, name, id string) (map[string]any, error) {
	provider, err := GetProvider(s.registry)
	if err != nil {
		return nil, err
	}
	return provider.Get(ctx, name, id)
}
