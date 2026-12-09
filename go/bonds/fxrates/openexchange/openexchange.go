// Package openexchange supplies OpenExchangeRates daily and historical quotes.
package openexchange

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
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
	AppID             string `json:"-"`
	BaseURL, Pivot    string
	Timeout, CacheTTL time.Duration
	// DisableLocalCache keeps only one-second shared reuse when Cache is supplied.
	DisableLocalCache bool
	Client            httpclient.Client `json:"-"`
	Cache             cache.Provider    `json:"-"`
	Clock             func() time.Time  `json:"-"`
}

func (Config) String() string     { return "Open Exchange Rates configuration" }
func (c Config) GoString() string { return c.String() }

// Provider implements dated Open Exchange Rates quotes and conversions.
type Provider struct{ *fxrates.Client }

var _ fxrates.Provider = (*Provider)(nil)

type provider struct {
	transport vendorwire.Transport
	cache     fxwire.Cache
	appID     string
	pivot     string
}

func New(cfg Config) (*Provider, error) {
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
	transport, err := vendorwire.NewWithoutRedirects(cfg.BaseURL, cfg.Timeout, cfg.Client)
	if err != nil {
		return nil, err
	}
	if cfg.CacheTTL < 0 {
		return nil, errors.New("Open Exchange Rates: invalid cache lifetime")
	}
	key := "openexchange:" + cfg.BaseURL + ":" + pivot
	var memo fxwire.Cache
	if cfg.DisableLocalCache {
		memo = fxwire.NewSharedCache(key, cfg.Cache)
	} else {
		memo, err = fxwire.NewCache(key, cfg.CacheTTL, cfg.Cache, cfg.Clock)
		if err != nil {
			return nil, err
		}
	}
	client, err := fxrates.New(&provider{transport, memo, cfg.AppID, pivot})
	if err != nil {
		return nil, err
	}
	return &Provider{Client: client}, nil
}

// NewFromEnv uses OPENEXCHANGE_FX_BASE_URL when no mirror was supplied.
func NewFromEnv(cfg Config) (*Provider, error) {
	if cfg.BaseURL == "" {
		cfg.BaseURL = os.Getenv("OPENEXCHANGE_FX_BASE_URL")
	}
	return New(cfg)
}

// ComputeRate returns target units per source unit using the snapshot pivot.
func ComputeRate(snapshot fxrates.DailyRates, from, to string) (float64, error) {
	return snapshot.CrossRate(from, to)
}

// Convert applies the reference rate to the amount with caller-selected unit scales.
func (p *Provider) Convert(ctx context.Context, amount int64, from, to string, options fxrates.Options) (int64, error) {
	return fxwire.ConvertReference(ctx, p.Client, amount, from, to, options)
}

// Response is the quote data returned by the latest and historical endpoints.
type Response struct {
	Timestamp int64              `json:"timestamp"`
	Pivot     string             `json:"base"`
	Rates     map[string]float64 `json:"rates"`
}

// SnapshotFromBody validates the quote response and includes the pivot at rate 1.
func SnapshotFromBody(wire Response) (fxrates.DailyRates, error) {
	if wire.Pivot == "" || wire.Pivot != fxrates.Code(wire.Pivot) || wire.Timestamp <= 0 || wire.Timestamp >= 253402300800 {
		return fxrates.DailyRates{}, fxrates.ErrUpstream
	}
	data := fxrates.DailyRates{Pivot: wire.Pivot, AsOf: time.Unix(wire.Timestamp, 0).UTC(), Rates: map[string]float64{wire.Pivot: 1}}
	for code, value := range wire.Rates {
		if code != wire.Pivot && code != "" && code == fxrates.Code(code) && fxrates.ValidRate(value) {
			data.Rates[code] = value
		}
	}
	if len(data.Rates) < 2 {
		return fxrates.DailyRates{}, fxrates.ErrUpstream
	}
	return data, nil
}

func (p *provider) credential() string {
	if p.appID != "" {
		return p.appID
	}
	return os.Getenv("OPENEXCHANGE_APP_ID")
}

func scopedCacheKey(appID, key string) string {
	digest := sha256.Sum256([]byte(appID))
	return hex.EncodeToString(digest[:16]) + ":" + key
}

func (p *provider) Daily(ctx context.Context, options fxrates.Options) (fxrates.DailyRates, error) {
	appID := p.credential()
	if appID == "" {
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
	return fxwire.Load(ctx, p.cache, scopedCacheKey(appID, key), valid, func(ctx context.Context) (fxrates.DailyRates, error) {
		params := url.Values{"app_id": {appID}, "base": {p.pivot}}
		wire, _, err := vendorwire.Read[Response](ctx, p.transport, path, params, nil, fxrates.ErrUpstream, fxrates.ErrRateLimit)
		if err != nil {
			return fxrates.DailyRates{}, err
		}
		data, err := SnapshotFromBody(wire)
		if err != nil || !valid(data) {
			return fxrates.DailyRates{}, fxrates.ErrUpstream
		}
		return data, nil
	})
}

func (p *provider) Currencies(ctx context.Context) ([]string, error) {
	appID := p.credential()
	if appID == "" {
		return nil, fxrates.ErrMissingKey
	}
	return fxwire.Load(ctx, p.cache, scopedCacheKey(appID, "currencies"), func(codes []string) bool { return len(codes) > 0 }, func(ctx context.Context) ([]string, error) {
		wire, _, err := vendorwire.Read[map[string]string](ctx, p.transport, "/currencies.json", url.Values{"app_id": {appID}}, nil, fxrates.ErrUpstream, fxrates.ErrRateLimit)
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
