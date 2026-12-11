// Package equityprices defines normalized equity pricing and company statistics.
package equityprices

import (
	"context"
	"errors"
	"time"

	"github.com/molecule-dev/molecule/go/infrastructure/bond"
)

// Category is the equity prices provider bond category.
const Category = "equity-prices"

var ErrUnbonded = errors.New("equity price provider is not configured")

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

// GetQuote returns the latest quote for a security.
func GetQuote(ctx context.Context, registry *bond.Registry, symbol string) (Quote, error) {
	provider, err := GetProvider(registry)
	if err != nil {
		return Quote{}, err
	}
	return provider.Quote(ctx, symbol)
}

// GetHistorical returns historical bars for a security and price range.
func GetHistorical(ctx context.Context, registry *bond.Registry, symbol string, priceRange Range) ([]Bar, error) {
	provider, err := GetProvider(registry)
	if err != nil {
		return nil, err
	}
	return provider.Historical(ctx, symbol, priceRange)
}

// GetFundamentals returns fundamentals published for a security.
func GetFundamentals(ctx context.Context, registry *bond.Registry, symbol string) (Fundamentals, error) {
	provider, err := GetProvider(registry)
	if err != nil {
		return Fundamentals{}, err
	}
	return provider.Fundamentals(ctx, symbol)
}

// SearchSymbol returns securities matching a query.
func SearchSymbol(ctx context.Context, registry *bond.Registry, query string) ([]Match, error) {
	provider, err := GetProvider(registry)
	if err != nil {
		return nil, err
	}
	return provider.Search(ctx, query)
}

// ListSupportedExchanges returns exchanges covered by the provider.
func ListSupportedExchanges(ctx context.Context, registry *bond.Registry) ([]string, error) {
	provider, err := GetProvider(registry)
	if err != nil {
		return nil, err
	}
	return provider.Exchanges(ctx)
}

// Range names the requested historical window.
type Range string

const (
	Day       Range = "1d"
	FiveDays  Range = "5d"
	Month     Range = "1m"
	Quarter   Range = "3m"
	HalfYear  Range = "6m"
	Year      Range = "1y"
	FiveYears Range = "5y"
	Max       Range = "max"
)

var (
	ErrMissingKey       = errors.New("equity prices: missing API key")
	ErrRateLimited      = errors.New("equity prices: vendor rate limit")
	ErrUpstream         = errors.New("equity prices: upstream response failed")
	ErrUnsupportedRange = errors.New("equity prices: unsupported historical range")
)

// Quote is a point-in-time price in native currency major units.
type Quote struct {
	Symbol   string    `json:"symbol"`
	Price    float64   `json:"price"`
	Currency string    `json:"currency"`
	Time     time.Time `json:"ts"`
	Exchange string    `json:"exchange,omitempty"`
}

// Bar is a historical close at the period start.
type Bar struct {
	Time  time.Time `json:"ts"`
	Close float64   `json:"close"`
}

// Fundamentals is a snapshot whose optional values are explicitly nullable.
type Fundamentals struct {
	Symbol        string   `json:"symbol"`
	MarketCap     *float64 `json:"marketCap,omitempty"`
	PERatio       *float64 `json:"peRatio,omitempty"`
	EPS           *float64 `json:"eps,omitempty"`
	DividendYield *float64 `json:"dividendYield,omitempty"`
	Currency      string   `json:"currency,omitempty"`
}

// Match identifies a security returned from a symbol search.
type Match struct {
	Symbol   string `json:"symbol"`
	Name     string `json:"name"`
	Exchange string `json:"exchange,omitempty"`
	Currency string `json:"currency,omitempty"`
}

// Provider normalizes listed securities and pricing across vendors.
type Provider interface {
	Quote(context.Context, string) (Quote, error)
	Historical(context.Context, string, Range) ([]Bar, error)
	Fundamentals(context.Context, string) (Fundamentals, error)
	Search(context.Context, string) ([]Match, error)
	Exchanges(context.Context) ([]string, error)
}
