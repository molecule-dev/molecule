// Package polygon normalizes Polygon equity prices and market reference data.
package polygon

import (
	"context"
	"encoding/json"
	"errors"
	"net/url"
	"os"
	"slices"
	"strings"
	"time"

	"golang.org/x/sync/errgroup"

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

func (Config) String() string     { return "Polygon provider configuration" }
func (c Config) GoString() string { return c.String() }

type Provider struct {
	transport vendorwire.Transport
	key       string
	clock     func() time.Time
}

func (Provider) String() string     { return "Polygon equity prices provider" }
func (p Provider) GoString() string { return p.String() }

var _ equityprices.Provider = (*Provider)(nil)

func New(config Config) (*Provider, error) {
	environmentEndpoint := os.Getenv("POLYGON_BASE_URL")
	if config.BaseURL == "" {
		config.BaseURL = environmentEndpoint
	}
	if config.BaseURL == "" {
		config.BaseURL = "https://api.polygon.io"
	}
	if config.APIKey == "" {
		endpoint, err := url.Parse(config.BaseURL)
		if err == nil && (config.BaseURL == environmentEndpoint || strings.EqualFold(endpoint.Hostname(), "api.polygon.io") ||
			strings.EqualFold(endpoint.Hostname(), "api.massive.com")) {
			config.APIKey = os.Getenv("POLYGON_API_KEY")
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

type RateLimitError struct {
	RetryAfter *time.Duration
}

func (*RateLimitError) Error() string { return equityprices.ErrRateLimited.Error() }
func (*RateLimitError) Unwrap() error { return equityprices.ErrRateLimited }

func read[T any](ctx context.Context, p *Provider, path string, params url.Values) (T, error) {
	var result T
	if p.key == "" {
		return result, equityprices.ErrMissingKey
	}
	if params == nil {
		params = make(url.Values)
	}
	params.Set("apiKey", p.key)
	body, header, err := vendorwire.Read[json.RawMessage](ctx, p.transport, path, params, nil, equityprices.ErrUpstream, equityprices.ErrRateLimited)
	if errors.Is(err, equityprices.ErrRateLimited) {
		return result, &RateLimitError{RetryAfter: vendorwire.RetryAfter(header.Get("Retry-After"), p.clock())}
	}
	if err != nil {
		return result, err
	}
	var envelope struct{ Status string }
	if json.Unmarshal(body, &envelope) != nil || envelope.Status != "" && envelope.Status != "OK" && envelope.Status != "DELAYED" || json.Unmarshal(body, &result) != nil {
		return result, equityprices.ErrUpstream
	}
	return result, nil
}

func (p *Provider) Quote(ctx context.Context, symbol string) (equityprices.Quote, error) {
	type trade struct {
		Ticker  string
		Results struct {
			Price *float64 `json:"p"`
			Time  *int64   `json:"t"`
		}
	}
	body, err := read[trade](ctx, p, "/v2/last/trade/"+url.PathEscape(symbol), nil)
	if err != nil {
		return equityprices.Quote{}, err
	}
	if body.Results.Price == nil {
		return equityprices.Quote{}, equityprices.ErrUpstream
	}
	if body.Ticker != "" {
		symbol = body.Ticker
	}
	when := p.clock().UTC()
	if body.Results.Time != nil {
		when = time.UnixMilli(*body.Results.Time / int64(time.Millisecond)).UTC()
	}
	return equityprices.Quote{Symbol: symbol, Price: *body.Results.Price, Time: when, Currency: "USD"}, nil
}

type window struct {
	step string
	days int
	cap  int
}

var ranges = map[equityprices.Range]window{
	equityprices.Day: {"5/minute", 1, 80}, equityprices.FiveDays: {"30/minute", 5, 80},
	equityprices.Month: {"1/day", 31, 22}, equityprices.Quarter: {"1/day", 92, 66}, equityprices.HalfYear: {"1/day", 183, 132},
	equityprices.Year: {"1/day", 366, 264}, equityprices.FiveYears: {"1/week", 5 * 365, 264}, equityprices.Max: {"1/month", 50 * 365, 0},
}

func (p *Provider) Historical(ctx context.Context, symbol string, period equityprices.Range) ([]equityprices.Bar, error) {
	config, ok := ranges[period]
	if !ok {
		return nil, equityprices.ErrUnsupportedRange
	}
	if p.clock == nil {
		return nil, equityprices.ErrMissingKey
	}
	now := p.clock().UTC()
	path := "/v2/aggs/ticker/" + url.PathEscape(symbol) + "/range/" + config.step + "/" +
		now.AddDate(0, 0, -config.days).Format(time.DateOnly) + "/" + now.Format(time.DateOnly)
	type aggregate struct {
		Results []struct {
			Close *float64 `json:"c"`
			Time  *int64   `json:"t"`
		}
	}
	body, err := read[aggregate](ctx, p, path, url.Values{"adjusted": {"true"}, "sort": {"asc"}, "limit": {"5000"}})
	if err != nil {
		return nil, err
	}
	rows := body.Results
	if config.cap != 0 && len(rows) > config.cap {
		rows = rows[len(rows)-config.cap:]
	}
	result := make([]equityprices.Bar, 0, len(rows))
	for _, row := range rows {
		if row.Close != nil && row.Time != nil {
			result = append(result, equityprices.Bar{Time: time.UnixMilli(*row.Time).UTC(), Close: *row.Close})
		}
	}
	return result, nil
}

func (p *Provider) Search(ctx context.Context, term string) ([]equityprices.Match, error) {
	type matches struct {
		Results []struct {
			Ticker   string
			Name     string
			Exchange string `json:"primary_exchange"`
			Currency string `json:"currency_name"`
		}
	}
	body, err := read[matches](ctx, p, "/v3/reference/tickers", url.Values{
		"search": {term}, "active": {"true"}, "market": {"stocks"}, "limit": {"10"},
	})
	if err != nil {
		return nil, err
	}
	result := make([]equityprices.Match, 0, len(body.Results))
	for _, row := range body.Results {
		if row.Ticker != "" && row.Name != "" {
			result = append(result, equityprices.Match{Symbol: row.Ticker, Name: row.Name, Exchange: row.Exchange, Currency: strings.ToUpper(row.Currency)})
		}
	}
	return result, nil
}

type details struct {
	Results struct {
		Ticker    string
		Currency  string   `json:"currency_name"`
		MarketCap *float64 `json:"market_cap"`
	}
}

type financials struct {
	Results []struct {
		Financials struct {
			Income struct {
				Basic   struct{ Value *float64 } `json:"basic_earnings_per_share"`
				Diluted struct{ Value *float64 } `json:"diluted_earnings_per_share"`
			} `json:"income_statement"`
		}
	}
}

func (p *Provider) Fundamentals(ctx context.Context, symbol string) (equityprices.Fundamentals, error) {
	var meta details
	var statements financials
	var price *float64
	group, requestCtx := errgroup.WithContext(ctx)
	group.Go(func() (err error) {
		meta, err = read[details](requestCtx, p, "/v3/reference/tickers/"+url.PathEscape(symbol), nil)
		return err
	})
	group.Go(func() (err error) {
		statements, err = read[financials](requestCtx, p, "/vX/reference/financials", url.Values{"ticker": {symbol}, "limit": {"1"}})
		return err
	})
	group.Go(func() error {
		if quote, err := p.Quote(requestCtx, symbol); err == nil {
			price = &quote.Price
		}
		return nil
	})
	if err := group.Wait(); err != nil {
		return equityprices.Fundamentals{}, err
	}
	if meta.Results.Ticker != "" {
		symbol = meta.Results.Ticker
	}
	result := equityprices.Fundamentals{Symbol: symbol, Currency: strings.ToUpper(meta.Results.Currency), MarketCap: meta.Results.MarketCap}
	if len(statements.Results) != 0 {
		income := statements.Results[0].Financials.Income
		result.EPS = income.Diluted.Value
		if result.EPS == nil {
			result.EPS = income.Basic.Value
		}
		if price != nil && result.EPS != nil && *result.EPS != 0 {
			ratio := *price / *result.EPS
			result.PERatio = &ratio
		}
	}
	return result, nil
}

func (p *Provider) Exchanges(ctx context.Context) ([]string, error) {
	type exchanges struct {
		Results []struct {
			Acronym      *string
			MIC          *string
			OperatingMIC *string `json:"operating_mic"`
			Type         string
		}
	}
	body, err := read[exchanges](ctx, p, "/v3/reference/exchanges", url.Values{"asset_class": {"stocks"}})
	if err != nil {
		return nil, err
	}
	result := make([]string, 0, len(body.Results))
	for _, row := range body.Results {
		if row.Type != "" && row.Type != "exchange" {
			continue
		}
		for _, code := range []*string{row.Acronym, row.MIC, row.OperatingMIC} {
			if code != nil {
				if *code != "" {
					result = append(result, *code)
				}
				break
			}
		}
	}
	slices.Sort(result)
	return slices.Compact(result), nil
}
