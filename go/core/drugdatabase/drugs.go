// Package drugdatabase defines read-only drug identity and source data lookups.
package drugdatabase

import (
	"context"
	"errors"

	"github.com/molecule-dev/molecule/go/infrastructure/bond"
)

const Category = "drug-database"

var ErrUnbonded = errors.New("drug database provider is not configured")

type DrugID string
type Severity string

const (
	Unknown  Severity = "unknown"
	Low      Severity = "low"
	Moderate Severity = "moderate"
	High     Severity = "high"
)

type DrugMatch struct {
	ID          DrugID  `json:"id"`
	Name        string  `json:"name"`
	GenericName *string `json:"genericName"`
	BrandName   *string `json:"brandName"`
	Source      string  `json:"source"`
}

type DrugIngredient struct {
	ID       *DrugID `json:"id"`
	Name     string  `json:"name"`
	Strength *string `json:"strength"`
}

type DrugDetail struct {
	DrugMatch
	DosageForms []string         `json:"dosageForms"`
	Ingredients []DrugIngredient `json:"ingredients"`
}

type DrugInteraction struct {
	DrugIDs     []DrugID `json:"drugIds"`
	Severity    Severity `json:"severity"`
	Description string   `json:"description"`
	Sources     []string `json:"sources"`
}

type Provider interface {
	SearchDrug(context.Context, string) ([]DrugMatch, error)
	GetDrug(context.Context, DrugID) (*DrugDetail, error)
	// CheckInteractions reports entries available from the source. A source
	// with a discontinued interaction feed returns an empty result.
	CheckInteractions(context.Context, []DrugID) ([]DrugInteraction, error)
	GetNDCs(context.Context, DrugID) ([]string, error)
}

func SetProvider(registry *bond.Registry, provider Provider) error {
	return bond.Replace(registry, Category, provider)
}

func GetProvider(registry *bond.Registry) (Provider, error) {
	if registry != nil {
		if provider, ok := bond.Get[Provider](registry, Category); ok {
			return provider, nil
		}
	}
	return nil, ErrUnbonded
}

func HasProvider(registry *bond.Registry) bool {
	_, err := GetProvider(registry)
	return err == nil
}

func SearchDrug(ctx context.Context, registry *bond.Registry, query string) ([]DrugMatch, error) {
	provider, err := GetProvider(registry)
	if err != nil {
		return nil, err
	}
	return provider.SearchDrug(ctx, query)
}

func GetDrug(ctx context.Context, registry *bond.Registry, id DrugID) (*DrugDetail, error) {
	provider, err := GetProvider(registry)
	if err != nil {
		return nil, err
	}
	return provider.GetDrug(ctx, id)
}

func CheckInteractions(ctx context.Context, registry *bond.Registry, ids []DrugID) ([]DrugInteraction, error) {
	provider, err := GetProvider(registry)
	if err != nil {
		return nil, err
	}
	return provider.CheckInteractions(ctx, ids)
}

func GetNDCs(ctx context.Context, registry *bond.Registry, id DrugID) ([]string, error) {
	provider, err := GetProvider(registry)
	if err != nil {
		return nil, err
	}
	return provider.GetNDCs(ctx, id)
}
