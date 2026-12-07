// Package nutritiondatabase defines product lookups and normalized nutrition facts.
package nutritiondatabase

import (
	"context"
	"errors"

	"github.com/molecule-dev/molecule/go/infrastructure/bond"
)

const Category = "nutrition-database"

var ErrUnbonded = errors.New("nutrition database provider is not configured")

type FoodID string
type Barcode string
type Unit string

const (
	Grams       Unit = "g"
	Millilitres Unit = "ml"
)

// Nutrient pointers distinguish unavailable data from measured zero.
type NutritionFacts struct {
	ReferenceQuantity float64  `json:"referenceQuantity"`
	ReferenceUnit     Unit     `json:"referenceUnit"`
	Calories          *float64 `json:"calories"`
	Protein           *float64 `json:"protein"`
	Fat               *float64 `json:"fat"`
	SaturatedFat      *float64 `json:"saturatedFat"`
	Carbs             *float64 `json:"carbs"`
	Sugar             *float64 `json:"sugar"`
	Fiber             *float64 `json:"fiber"`
	Sodium            *float64 `json:"sodium"`
}

type ServingSize struct {
	Quantity float64 `json:"quantity"`
	Unit     Unit    `json:"unit"`
	Label    string  `json:"label"`
}

type PerServing struct {
	NutritionFacts
	Serving ServingSize `json:"serving"`
}

type FoodNutrition struct {
	ID              FoodID         `json:"id"`
	Name            string         `json:"name"`
	Brand           *string        `json:"brand"`
	Barcode         *Barcode       `json:"barcode"`
	Nutrition       NutritionFacts `json:"nutrition"`
	PerServing      *PerServing    `json:"perServing"`
	ImageURL        *string        `json:"imageUrl"`
	IngredientsText string         `json:"ingredientsText"`
	Source          string         `json:"source"`
}

type SearchOptions struct {
	Limit int
	Page  int
}

type Provider interface {
	SearchFood(context.Context, string, SearchOptions) ([]FoodNutrition, error)
	GetFoodByBarcode(context.Context, Barcode) (*FoodNutrition, error)
	GetFood(context.Context, FoodID) (*FoodNutrition, error)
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

func SearchFood(ctx context.Context, registry *bond.Registry, query string, options SearchOptions) ([]FoodNutrition, error) {
	provider, err := GetProvider(registry)
	if err != nil {
		return nil, err
	}
	return provider.SearchFood(ctx, query, options)
}

func GetFoodByBarcode(ctx context.Context, registry *bond.Registry, barcode Barcode) (*FoodNutrition, error) {
	provider, err := GetProvider(registry)
	if err != nil {
		return nil, err
	}
	return provider.GetFoodByBarcode(ctx, barcode)
}

func GetFood(ctx context.Context, registry *bond.Registry, id FoodID) (*FoodNutrition, error) {
	provider, err := GetProvider(registry)
	if err != nil {
		return nil, err
	}
	return provider.GetFood(ctx, id)
}
