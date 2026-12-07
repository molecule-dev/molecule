// Package cryptoprices defines normalized cryptocurrency market data.
package cryptoprices

import (
	"context"
	"errors"
	"time"
)

const Category = "crypto-prices"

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
