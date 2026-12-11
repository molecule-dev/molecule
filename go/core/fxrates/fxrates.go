// Package fxrates defines dated foreign-exchange snapshots and integer conversions.
package fxrates

import (
	"context"
	"errors"
	"math"
	"math/big"
	"strconv"
	"strings"
	"time"

	"golang.org/x/text/currency"

	"github.com/molecule-dev/molecule/go/infrastructure/bond"
)

const Category = "fx-rates"

var ErrUnbonded = errors.New("foreign-exchange provider is not configured")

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

// GetRate returns target major units per unit of the source currency.
func GetRate(ctx context.Context, registry *bond.Registry, from, to string, options Options) (float64, error) {
	provider, err := GetProvider(registry)
	if err != nil {
		return 0, err
	}
	return provider.GetRate(ctx, from, to, options)
}

// GetDailyRates returns the provider's requested reference snapshot.
func GetDailyRates(ctx context.Context, registry *bond.Registry, options Options) (DailyRates, error) {
	provider, err := GetProvider(registry)
	if err != nil {
		return DailyRates{}, err
	}
	return provider.Daily(ctx, options)
}

// Convert converts integer currency minor units through the bonded provider.
func Convert(ctx context.Context, registry *bond.Registry, amount int64, from, to string, options Options) (int64, error) {
	provider, err := GetProvider(registry)
	if err != nil {
		return 0, err
	}
	return provider.Convert(ctx, amount, from, to, options)
}

// ListSupportedCurrencies returns the provider's published currency codes.
func ListSupportedCurrencies(ctx context.Context, registry *bond.Registry) ([]string, error) {
	provider, err := GetProvider(registry)
	if err != nil {
		return nil, err
	}
	return provider.Currencies(ctx)
}

var (
	ErrCurrency   = errors.New("fx rates: currency is invalid or unavailable")
	ErrSnapshot   = errors.New("fx rates: no matching reference snapshot")
	ErrUpstream   = errors.New("fx rates: upstream response failed")
	ErrRateLimit  = errors.New("fx rates: upstream rate limit")
	ErrMissingKey = errors.New("fx rates: upstream credentials are required")
	ErrOverflow   = errors.New("fx rates: converted amount is outside the int64 range")
)

type Options struct{ AsOf time.Time }

type DailyRates struct {
	Pivot string             `json:"pivot"`
	AsOf  time.Time          `json:"asOf"`
	Rates map[string]float64 `json:"rates"`
}

type Rate struct {
	From string    `json:"from"`
	To   string    `json:"to"`
	Rate float64   `json:"rate"`
	AsOf time.Time `json:"asOf"`
}

// Source implements the wire-specific part of a provider.
type Source interface {
	Daily(context.Context, Options) (DailyRates, error)
	Currencies(context.Context) ([]string, error)
}

type Provider interface {
	Source
	GetRate(context.Context, string, string, Options) (float64, error)
	Convert(context.Context, int64, string, string, Options) (int64, error)
}

// Client derives cross-rates and converts minor units for a paired source.
type Client struct{ source Source }

var _ Provider = (*Client)(nil)

func New(source Source) (*Client, error) {
	if source == nil {
		return nil, ErrSnapshot
	}
	return &Client{source: source}, nil
}

func (c *Client) Daily(ctx context.Context, options Options) (DailyRates, error) {
	if c == nil || c.source == nil {
		return DailyRates{}, ErrSnapshot
	}
	return c.source.Daily(ctx, options)
}

func (c *Client) Currencies(ctx context.Context) ([]string, error) {
	if c == nil || c.source == nil {
		return nil, ErrSnapshot
	}
	return c.source.Currencies(ctx)
}

func Code(code string) string {
	code = strings.TrimSpace(strings.ToUpper(code))
	if len(code) != 3 {
		return ""
	}
	for i := range len(code) {
		if code[i] < 'A' || code[i] > 'Z' {
			return ""
		}
	}
	return code
}

func ValidRate(value float64) bool { return value > 0 && !math.IsInf(value, 0) }

func (c *Client) GetRate(ctx context.Context, from, to string, options Options) (float64, error) {
	if Code(from) == "" || Code(to) == "" {
		return 0, ErrCurrency
	}
	snapshot, err := c.Daily(ctx, options)
	if err != nil {
		return 0, err
	}
	return snapshot.CrossRate(from, to)
}

func (snapshot DailyRates) CrossRate(from, to string) (float64, error) {
	from, to = Code(from), Code(to)
	if from == "" || to == "" {
		return 0, ErrCurrency
	}
	if from == to {
		return 1, nil
	}
	a, b := snapshot.Rates[from], snapshot.Rates[to]
	if !ValidRate(a) || !ValidRate(b) || !ValidRate(b/a) {
		return 0, ErrCurrency
	}
	return b / a, nil
}

// Convert converts an amount in the source currency's ISO minor units to the
// target currency's minor units. Half units round toward positive infinity.
func (c *Client) Convert(ctx context.Context, amount int64, from, to string, options Options) (int64, error) {
	from, to = Code(from), Code(to)
	if from == "" || to == "" {
		return 0, ErrCurrency
	}
	if from == to {
		return amount, nil
	}
	fromUnit, err := currency.ParseISO(from)
	if err != nil {
		return 0, ErrCurrency
	}
	toUnit, err := currency.ParseISO(to)
	if err != nil {
		return 0, ErrCurrency
	}
	fromScale, _ := currency.Standard.Rounding(fromUnit)
	toScale, _ := currency.Standard.Rounding(toUnit)
	snapshot, err := c.Daily(ctx, options)
	if err != nil {
		return 0, err
	}
	a, b := snapshot.Rates[from], snapshot.Rates[to]
	if !ValidRate(a) || !ValidRate(b) {
		return 0, ErrCurrency
	}
	// Use the original quoted decimal values before converting to an integer.
	fromRate, _ := new(big.Rat).SetString(strconv.FormatFloat(a, 'g', -1, 64))
	toRate, _ := new(big.Rat).SetString(strconv.FormatFloat(b, 'g', -1, 64))
	value := new(big.Rat).Quo(toRate, fromRate)
	value.Mul(value, new(big.Rat).SetInt64(amount))
	digits := max(toScale-fromScale, fromScale-toScale)
	scale := new(big.Int).Exp(big.NewInt(10), big.NewInt(int64(digits)), nil)
	if toScale < fromScale {
		value.Quo(value, new(big.Rat).SetInt(scale))
	} else {
		value.Mul(value, new(big.Rat).SetInt(scale))
	}
	value.Add(value, big.NewRat(1, 2))
	whole, fraction := new(big.Int), new(big.Int)
	whole.QuoRem(value.Num(), value.Denom(), fraction)
	if fraction.Sign() < 0 {
		whole.Sub(whole, big.NewInt(1))
	}
	if !whole.IsInt64() {
		return 0, ErrOverflow
	}
	return whole.Int64(), nil
}
