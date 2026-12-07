// Package openexchange supplies OpenExchangeRates daily and historical quotes.
package openexchange

import (
	"context"
	"net/url"
	"os"
	"sort"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/fxrates/internal/fxwire"
	"github.com/molecule-dev/molecule/go/core/cache"
	"github.com/molecule-dev/molecule/go/core/fxrates"
	"github.com/molecule-dev/molecule/go/core/httpclient"
	"github.com/molecule-dev/molecule/go/internal/vendorwire"
)

type Config struct {
	AppID, BaseURL, Pivot string
	Timeout, CacheTTL     time.Duration
	Client                httpclient.Client
	Cache                 cache.Provider
	Clock                 func() time.Time
}

type provider struct {
	transport vendorwire.Transport
	cache     fxwire.Cache
	appID     string
	pivot     string
}

func New(cfg Config) (*fxrates.Client, error) {
	if cfg.AppID == "" {
		cfg.AppID = os.Getenv("OPENEXCHANGE_APP_ID")
	}
	if cfg.BaseURL == "" {
		cfg.BaseURL = "https://openexchangerates.org/api"
	}
	if cfg.Pivot == "" {
		cfg.Pivot = "USD"
	}
	pivot := fxrates.Code(cfg.Pivot)
	if pivot == "" {
		return nil, fxrates.ErrCurrency
	}
	transport, err := vendorwire.New(cfg.BaseURL, cfg.Timeout, cfg.Client)
	if err != nil {
		return nil, err
	}
	memo, err := fxwire.NewCache("openexchange:"+cfg.BaseURL+":"+pivot, cfg.CacheTTL, cfg.Cache, cfg.Clock)
	if err != nil {
		return nil, err
	}
	return fxrates.New(&provider{transport, memo, cfg.AppID, pivot})
}

type response struct {
	Timestamp int64              `json:"timestamp"`
	Pivot     string             `json:"base"`
	Rates     map[string]float64 `json:"rates"`
}

func (p *provider) Daily(ctx context.Context, options fxrates.Options) (fxrates.DailyRates, error) {
	if p.appID == "" {
		return fxrates.DailyRates{}, fxrates.ErrMissingKey
	}
	key, path := "latest", "/latest.json"
	if !options.AsOf.IsZero() {
		date := options.AsOf.UTC()
		if date.Year() < 1 || date.Year() > 9999 {
			return fxrates.DailyRates{}, fxrates.ErrSnapshot
		}
		key = date.Format(time.DateOnly)
		path = "/historical/" + key + ".json"
	}
	valid := func(data fxrates.DailyRates) bool {
		return data.Pivot == p.pivot && data.Rates[p.pivot] == 1 && len(data.Rates) > 1 && !data.AsOf.IsZero() &&
			(key == "latest" || data.AsOf.UTC().Format(time.DateOnly) == key)
	}
	return fxwire.Load(ctx, p.cache, key, valid, func(ctx context.Context) (fxrates.DailyRates, error) {
		params := url.Values{"app_id": {p.appID}, "base": {p.pivot}}
		wire, _, err := vendorwire.Read[response](ctx, p.transport, path, params, nil, fxrates.ErrUpstream, fxrates.ErrRateLimit)
		if err != nil {
			return fxrates.DailyRates{}, err
		}
		if wire.Pivot != p.pivot || wire.Timestamp <= 0 || wire.Timestamp >= 253402300800 {
			return fxrates.DailyRates{}, fxrates.ErrUpstream
		}
		data := fxrates.DailyRates{Pivot: p.pivot, AsOf: time.Unix(wire.Timestamp, 0).UTC(), Rates: map[string]float64{p.pivot: 1}}
		for code, value := range wire.Rates {
			if code != p.pivot && code != "" && code == fxrates.Code(code) && fxrates.ValidRate(value) {
				data.Rates[code] = value
			}
		}
		if !valid(data) {
			return fxrates.DailyRates{}, fxrates.ErrUpstream
		}
		return data, nil
	})
}

func (p *provider) Currencies(ctx context.Context) ([]string, error) {
	if p.appID == "" {
		return nil, fxrates.ErrMissingKey
	}
	return fxwire.Load(ctx, p.cache, "currencies", func(codes []string) bool { return len(codes) > 0 }, func(ctx context.Context) ([]string, error) {
		wire, _, err := vendorwire.Read[map[string]string](ctx, p.transport, "/currencies.json", url.Values{"app_id": {p.appID}}, nil, fxrates.ErrUpstream, fxrates.ErrRateLimit)
		if err != nil {
			return nil, err
		}
		codes := make([]string, 0, len(wire))
		for code := range wire {
			if code != "" && code == fxrates.Code(code) {
				codes = append(codes, code)
			}
		}
		if len(codes) == 0 {
			return nil, fxrates.ErrUpstream
		}
		sort.Strings(codes)
		return codes, nil
	})
}
