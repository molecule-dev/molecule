// Package cryptoprices defines normalized cryptocurrency market data.
package cryptoprices

import (
	"context"
	"errors"
	"time"

	"github.com/molecule-dev/molecule/go/infrastructure/bond"
)

const Category = "crypto-prices"

var ErrUnbonded = errors.New("cryptocurrency price provider is not configured")

// SetProvider installs the default provider in an application registry.
func SetProvider(registry *bond.Registry, provider Provider) error {
	return bond.Replace(registry, Category, provider)
}

// GetProvider returns the default provider or ErrUnbonded.
func GetProvider(registry *bond.Registry) (Provider, error) {
	if registry != nil {
		if provider, ok := bond.Get[Provider](registry, Category); ok {
			return provider, nil
		}
	}
	return nil, ErrUnbonded
}

// HasProvider reports whether the app has a default provider.
func HasProvider(registry *bond.Registry) bool {
	_, err := GetProvider(registry)
	return err == nil
}

// ListCoins returns ranked market rows through the bonded provider.
func ListCoins(ctx context.Context, registry *bond.Registry, options ListOptions) ([]MarketRow, error) {
	provider, err := GetProvider(registry)
	if err != nil {
		return nil, err
	}
	return provider.List(ctx, options)
}

// GetPrice returns the latest quote in the selected currency.
func GetPrice(ctx context.Context, registry *bond.Registry, id, currency string) (Quote, error) {
	provider, err := GetProvider(registry)
	if err != nil {
		return Quote{}, err
	}
	return provider.Quote(ctx, id, currency)
}

// GetHistorical returns the selected coin's historical quotes for the given days.
func GetHistorical(ctx context.Context, registry *bond.Registry, id string, days int, currency string) ([]Point, error) {
	provider, err := GetProvider(registry)
	if err != nil {
		return nil, err
	}
	return provider.Historical(ctx, id, days, currency)
}

// ListSupportedSymbols returns symbols published by the default provider.
func ListSupportedSymbols(ctx context.Context, registry *bond.Registry) ([]string, error) {
	provider, err := GetProvider(registry)
	if err != nil {
		return nil, err
	}
	return provider.Symbols(ctx)
}

// GetMarketStats returns market statistics in the selected currency.
func GetMarketStats(ctx context.Context, registry *bond.Registry, id, currency string) (Stats, error) {
	provider, err := GetProvider(registry)
	if err != nil {
		return Stats{}, err
	}
	return provider.Stats(ctx, id, currency)
}

var (
	ErrMissingKey = errors.New("crypto prices: missing API key")
	ErrRateLimit  = errors.New("crypto prices: vendor rate limit")
	ErrUpstream   = errors.New("crypto prices: upstream response failed")
	ErrNoPrice    = errors.New("crypto prices: no price for the selected currency")
	ErrWindow     = errors.New("crypto prices: historical window must be positive")
)

// RateLimitError carries an optional upstream retry hint.
type RateLimitError struct {
	RetryAfter *time.Duration
}

func (*RateLimitError) Error() string { return ErrRateLimit.Error() }
func (*RateLimitError) Unwrap() error { return ErrRateLimit }

// Quote is the selected coin's last price and percentage change.
type Quote struct {
	ID         string    `json:"id"`
	VSCurrency string    `json:"vsCurrency"`
	Price      float64   `json:"price"`
	Change24h  *float64  `json:"change24h"`
	AsOf       time.Time `json:"asOf"`
}

// MarketRow is an entry in the currency market ranking.
type MarketRow struct {
	Quote
	Symbol string `json:"symbol"`
	Name   string `json:"name"`
	Rank   *int   `json:"rank"`
}

// Point is a price observed during the requested historical window.
type Point struct {
	Time  time.Time `json:"ts"`
	Price float64   `json:"price"`
}

// Stats contains price and optional aggregate market statistics.
type Stats struct {
	Quote
	MarketCap         *float64 `json:"marketCap"`
	Volume24h         *float64 `json:"volume24h"`
	CirculatingSupply *float64 `json:"circulatingSupply"`
	TotalSupply       *float64 `json:"totalSupply"`
}

// ListOptions controls currency, one-based pagination, and market-cap order.
type ListOptions struct {
	VSCurrency      string
	Limit, Page     int
	MarketCapAscend bool
}

// Provider retrieves market prices through a provider's own identifiers.
type Provider interface {
	List(context.Context, ListOptions) ([]MarketRow, error)
	Quote(context.Context, string, string) (Quote, error)
	Historical(context.Context, string, int, string) ([]Point, error)
	Symbols(context.Context) ([]string, error)
	Stats(context.Context, string, string) (Stats, error)
}
