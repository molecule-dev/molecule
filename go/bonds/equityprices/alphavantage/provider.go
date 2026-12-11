// Package alphavantage normalizes Alpha Vantage equity prices.
package alphavantage

import (
	"context"
	"encoding/json"
	"math"
	"net/url"
	"os"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/molecule-dev/molecule/go/core/equityprices"
	"github.com/molecule-dev/molecule/go/core/httpclient"
	"github.com/molecule-dev/molecule/go/internal/vendorwire"
)

type Config struct {
	APIKey, BaseURL string
	Timeout         time.Duration
	Client          httpclient.Client
	Clock           func() time.Time
}

func (Config) String() string     { return "Alpha Vantage provider configuration" }
func (c Config) GoString() string { return c.String() }

type Provider struct {
	transport vendorwire.Transport
	key       string
	clock     func() time.Time
}

func (Provider) String() string     { return "Alpha Vantage equity prices provider" }
func (p Provider) GoString() string { return p.String() }

var _ equityprices.Provider = (*Provider)(nil)

func New(config Config) (*Provider, error) {
	environmentEndpoint := os.Getenv("ALPHA_VANTAGE_BASE_URL")
	if config.BaseURL == "" {
		config.BaseURL = environmentEndpoint
	}
	if config.BaseURL == "" {
		config.BaseURL = "https://www.alphavantage.co"
	}
	if config.APIKey == "" {
		endpoint, err := url.Parse(config.BaseURL)
		if err == nil && (config.BaseURL == environmentEndpoint || strings.EqualFold(endpoint.Hostname(), "www.alphavantage.co")) {
			config.APIKey = os.Getenv("ALPHA_VANTAGE_API_KEY")
		}
	}
	if config.Clock == nil {
		config.Clock = time.Now
	}
	transport, err := vendorwire.New(config.BaseURL, config.Timeout, config.Client)
	if err != nil {
		return nil, err
	}
	return &Provider{transport: transport, key: config.APIKey, clock: config.Clock}, nil
}

func query[T any](ctx context.Context, p *Provider, function string, params url.Values) (T, error) {
	var result T
	if p.key == "" {
		return result, equityprices.ErrMissingKey
	}
	params.Set("function", function)
	params.Set("apikey", p.key)
	body, _, err := vendorwire.Read[json.RawMessage](ctx, p.transport, "/query", params, nil, equityprices.ErrUpstream, equityprices.ErrRateLimited)
	if err != nil {
		return result, err
	}
	var envelope struct {
		Note        string
		Information string
		Failure     string `json:"Error Message"`
	}
	if json.Unmarshal(body, &envelope) != nil {
		return result, equityprices.ErrUpstream
	}
	if strings.Contains(strings.ToLower(envelope.Note+" "+envelope.Information), "thank you for using alpha vantage") {
		return result, equityprices.ErrRateLimited
	}
	if envelope.Failure != "" || envelope.Information != "" || json.Unmarshal(body, &result) != nil {
		return result, equityprices.ErrUpstream
	}
	return result, nil
}

func number(raw string) *float64 {
	value, err := strconv.ParseFloat(strings.TrimSpace(raw), 64)
	if err != nil || math.IsNaN(value) || math.IsInf(value, 0) {
		return nil
	}
	return &value
}

func (p *Provider) Quote(ctx context.Context, symbol string) (equityprices.Quote, error) {
	var result equityprices.Quote
	type quote struct {
		Block struct {
			Symbol string `json:"01. symbol"`
			Price  string `json:"05. price"`
			Date   string `json:"07. latest trading day"`
		} `json:"Global Quote"`
	}
	body, err := query[quote](ctx, p, "GLOBAL_QUOTE", url.Values{"symbol": {symbol}})
	if err != nil {
		return result, err
	}
	price := number(body.Block.Price)
	if price == nil {
		return result, equityprices.ErrUpstream
	}
	if body.Block.Symbol != "" {
		symbol = body.Block.Symbol
	}
	timestamp, err := time.Parse(time.DateOnly, body.Block.Date)
	if err != nil {
		timestamp = p.clock().UTC()
	}
	return equityprices.Quote{Symbol: symbol, Price: *price, Currency: "USD", Time: timestamp}, nil
}

type rangeConfig struct {
	interval string
	full     bool
	limit    int
}

var ranges = map[equityprices.Range]rangeConfig{
	equityprices.Day: {"60min", false, 8}, equityprices.FiveDays: {"60min", false, 40},
	equityprices.Month: {limit: 22}, equityprices.Quarter: {limit: 66}, equityprices.HalfYear: {limit: 132},
	equityprices.Year: {full: true, limit: 264}, equityprices.FiveYears: {full: true, limit: 1320}, equityprices.Max: {full: true},
}

func (p *Provider) Historical(ctx context.Context, symbol string, period equityprices.Range) ([]equityprices.Bar, error) {
	config, ok := ranges[period]
	if !ok {
		return nil, equityprices.ErrUnsupportedRange
	}
	params := url.Values{"symbol": {symbol}, "outputsize": {"compact"}}
	if config.full {
		params.Set("outputsize", "full")
	}
	function, key, timeLayout := "TIME_SERIES_DAILY", "Time Series (Daily)", time.DateOnly
	if config.interval != "" {
		function, key, timeLayout = "TIME_SERIES_INTRADAY", "Time Series ("+config.interval+")", time.DateTime
		params.Set("interval", config.interval)
	}
	body, err := query[map[string]json.RawMessage](ctx, p, function, params)
	if err != nil {
		return nil, err
	}
	series := make(map[string]struct {
		Close string `json:"4. close"`
	})
	if len(body[key]) > 0 && json.Unmarshal(body[key], &series) != nil {
		return nil, equityprices.ErrUpstream
	}
	times := make([]string, 0, len(series))
	for key := range series {
		times = append(times, key)
	}
	slices.Sort(times)
	if config.limit != 0 && len(times) > config.limit {
		times = times[len(times)-config.limit:]
	}
	bars := make([]equityprices.Bar, 0, len(times))
	for _, key := range times {
		when, err := time.Parse(timeLayout, key)
		if close := number(series[key].Close); err == nil && close != nil {
			bars = append(bars, equityprices.Bar{Time: when, Close: *close})
		}
	}
	return bars, nil
}

func (p *Provider) Search(ctx context.Context, term string) ([]equityprices.Match, error) {
	type matches struct {
		Rows []struct {
			Symbol   string `json:"1. symbol"`
			Name     string `json:"2. name"`
			Exchange string `json:"4. region"`
			Currency string `json:"8. currency"`
		} `json:"bestMatches"`
	}
	body, err := query[matches](ctx, p, "SYMBOL_SEARCH", url.Values{"keywords": {term}})
	if err != nil {
		return nil, err
	}
	result := make([]equityprices.Match, 0, len(body.Rows))
	for _, match := range body.Rows {
		result = append(result, equityprices.Match(match))
	}
	return result, nil
}

func (p *Provider) Fundamentals(ctx context.Context, symbol string) (equityprices.Fundamentals, error) {
	type overview struct {
		Symbol, Currency, MarketCapitalization, PERatio, EPS, DividendYield string
	}
	body, err := query[overview](ctx, p, "OVERVIEW", url.Values{"symbol": {symbol}})
	if err != nil {
		return equityprices.Fundamentals{}, err
	}
	if body.Symbol != "" {
		symbol = body.Symbol
	}
	if body.Currency == "None" {
		body.Currency = ""
	}
	return equityprices.Fundamentals{
		Symbol: symbol, Currency: body.Currency, MarketCap: number(body.MarketCapitalization), PERatio: number(body.PERatio),
		EPS: number(body.EPS), DividendYield: number(body.DividendYield),
	}, nil
}

func (*Provider) Exchanges(ctx context.Context) ([]string, error) {
	return []string{"NYSE", "NASDAQ", "AMEX", "BATS", "NYSE ARCA", "NYSE MKT", "OTC"}, ctx.Err()
}
