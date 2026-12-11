// Package ecb supplies European Central Bank reference rates.
package ecb

import (
	"bytes"
	"context"
	"encoding/xml"
	"errors"
	"io"
	"net/http"
	"os"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/fxrates/internal/fxwire"
	"github.com/molecule-dev/molecule/go/core/cache"
	"github.com/molecule-dev/molecule/go/core/fxrates"
	"github.com/molecule-dev/molecule/go/core/httpclient"
	"github.com/molecule-dev/molecule/go/internal/vendorwire"
)

const pivot = "EUR"

type Config struct {
	BaseURL, DailyPath, HistoricalPath string
	Timeout, CacheTTL                  time.Duration
	// DisableLocalCache keeps only one-second shared reuse when Cache is supplied.
	DisableLocalCache bool
	Client            httpclient.Client `json:"-"`
	Cache             cache.Provider    `json:"-"`
	Clock             func() time.Time  `json:"-"`
}

// Provider implements dated ECB reference quotes and conversions.
type Provider struct{ *fxrates.Client }

var _ fxrates.Provider = (*Provider)(nil)

type provider struct {
	transport   vendorwire.Transport
	cache       fxwire.Cache
	dailyPath   string
	historyPath string
}

func New(cfg Config) (*Provider, error) {
	if cfg.BaseURL == "" {
		cfg.BaseURL = "https://www.ecb.europa.eu/stats/eurofxref"
	}
	if cfg.DailyPath == "" {
		cfg.DailyPath = "eurofxref-daily.xml"
	}
	if cfg.HistoricalPath == "" {
		cfg.HistoricalPath = "eurofxref-hist-90d.xml"
	}
	for _, key := range []string{cfg.DailyPath, cfg.HistoricalPath} {
		if strings.ContainsAny(key, ":%?#\\\x00\r\n") || strings.Contains(key, "..") {
			return nil, errors.New("ECB rates: invalid endpoint path")
		}
	}
	transport, err := vendorwire.New(cfg.BaseURL, cfg.Timeout, cfg.Client)
	if err != nil {
		return nil, err
	}
	if cfg.CacheTTL < 0 {
		return nil, errors.New("ECB rates: invalid cache lifetime")
	}
	key := "ecb:" + cfg.BaseURL + ":" + cfg.DailyPath + ":" + cfg.HistoricalPath
	var memo fxwire.Cache
	if cfg.DisableLocalCache {
		memo = fxwire.NewSharedCache(key, cfg.Cache)
	} else {
		memo, err = fxwire.NewCache(key, cfg.CacheTTL, cfg.Cache, cfg.Clock)
		if err != nil {
			return nil, err
		}
	}
	client, err := fxrates.New(&provider{transport, memo, "/" + strings.TrimLeft(cfg.DailyPath, "/"), "/" + strings.TrimLeft(cfg.HistoricalPath, "/")})
	if err != nil {
		return nil, err
	}
	return &Provider{Client: client}, nil
}

// NewFromEnv uses ECB_FX_BASE_URL when the caller leaves the endpoint unset.
func NewFromEnv(cfg Config) (*Provider, error) {
	if cfg.BaseURL == "" {
		cfg.BaseURL = os.Getenv("ECB_FX_BASE_URL")
	}
	return New(cfg)
}

// ComputeRate returns target units per source unit using the EUR pivot.
func ComputeRate(snapshot fxrates.DailyRates, from, to string) (float64, error) {
	return snapshot.CrossRate(from, to)
}

// Convert applies the reference rate to the amount with caller-selected unit scales.
func (p *Provider) Convert(ctx context.Context, amount int64, from, to string, options fxrates.Options) (int64, error) {
	return fxwire.ConvertReference(ctx, p.Client, amount, from, to, options)
}

func (p *provider) Daily(ctx context.Context, options fxrates.Options) (fxrates.DailyRates, error) {
	latest, err := p.snapshots(ctx, "latest", p.dailyPath)
	if err != nil {
		return fxrates.DailyRates{}, err
	}
	if options.AsOf.IsZero() || options.AsOf.UTC().Format(time.DateOnly) == latest[0].AsOf.Format(time.DateOnly) {
		return latest[0], nil
	}
	history, err := p.snapshots(ctx, "history", p.historyPath)
	if err != nil {
		return fxrates.DailyRates{}, err
	}
	for _, snapshot := range history {
		if !snapshot.AsOf.After(options.AsOf) {
			return snapshot, nil
		}
	}
	return fxrates.DailyRates{}, fxrates.ErrSnapshot
}

func (p *provider) Currencies(ctx context.Context) ([]string, error) {
	snapshot, err := p.Daily(ctx, fxrates.Options{})
	if err != nil {
		return nil, err
	}
	codes := make([]string, 0, len(snapshot.Rates))
	for code := range snapshot.Rates {
		codes = append(codes, code)
	}
	sort.Strings(codes)
	return codes, nil
}

func (p *provider) snapshots(ctx context.Context, key, path string) ([]fxrates.DailyRates, error) {
	return fxwire.Load(ctx, p.cache, key, validSnapshots, func(ctx context.Context) ([]fxrates.DailyRates, error) {
		response, err := p.transport.Do(ctx, httpclient.Request{Method: http.MethodGet, URL: path, Header: http.Header{"Accept": {"application/xml, text/xml"}}})
		if err != nil {
			return nil, err
		}
		return ParseXML(response.Body)
	})
}

type cube struct {
	Date     string `xml:"time,attr"`
	Currency string `xml:"currency,attr"`
	Rate     string `xml:"rate,attr"`
	Cubes    []cube `xml:"Cube"`
}

// ParseXML returns published daily snapshots, newest first.
func ParseXML(body []byte) ([]fxrates.DailyRates, error) {
	if len(body) == 0 || len(body) > 2<<20 {
		return nil, fxrates.ErrUpstream
	}
	document := struct {
		XMLName xml.Name `xml:"Envelope"`
		Cube    cube     `xml:"Cube"`
	}{}
	decoder := xml.NewDecoder(bytes.NewReader(body))
	for {
		token, err := decoder.Token()
		if err != nil {
			return nil, fxrates.ErrUpstream
		}
		if _, invalid := token.(xml.Directive); invalid {
			return nil, fxrates.ErrUpstream
		}
		if start, ok := token.(xml.StartElement); ok {
			if err := decoder.DecodeElement(&document, &start); err != nil {
				return nil, fxrates.ErrUpstream
			}
			break
		}
	}
	for {
		token, err := decoder.Token()
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			return nil, fxrates.ErrUpstream
		}
		switch token := token.(type) {
		case xml.StartElement, xml.Directive:
			return nil, fxrates.ErrUpstream
		case xml.CharData:
			if len(bytes.TrimSpace(token)) != 0 {
				return nil, fxrates.ErrUpstream
			}
		}
	}
	result := make([]fxrates.DailyRates, 0, len(document.Cube.Cubes))
	for _, dated := range document.Cube.Cubes {
		when, err := time.Parse(time.DateOnly, dated.Date)
		if err != nil {
			return nil, fxrates.ErrUpstream
		}
		rates := map[string]float64{pivot: 1}
		for _, leaf := range dated.Cubes {
			value, err := strconv.ParseFloat(leaf.Rate, 64)
			if err == nil && fxrates.ValidRate(value) && leaf.Currency != "" && leaf.Currency != pivot && leaf.Currency == fxrates.Code(leaf.Currency) {
				rates[leaf.Currency] = value
			}
		}
		result = append(result, fxrates.DailyRates{Pivot: pivot, AsOf: when, Rates: rates})
	}
	sort.SliceStable(result, func(i, j int) bool { return result[i].AsOf.After(result[j].AsOf) })
	if !validSnapshots(result) {
		return nil, fxrates.ErrSnapshot
	}
	return result, nil
}

func validSnapshots(data []fxrates.DailyRates) bool {
	if len(data) == 0 {
		return false
	}
	for _, snapshot := range data {
		if snapshot.Pivot != pivot || snapshot.AsOf.IsZero() || snapshot.Rates[pivot] != 1 || len(snapshot.Rates) < 2 {
			return false
		}
	}
	return true
}
