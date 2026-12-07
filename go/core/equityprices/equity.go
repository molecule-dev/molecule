// Package equityprices defines normalized equity pricing and company statistics.
package equityprices

import (
	"context"
	"errors"
	"time"
)

// Category is the equity prices provider bond category.
const Category = "equity-prices"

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
