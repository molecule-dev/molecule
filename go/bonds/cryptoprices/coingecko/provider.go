// Package coingecko normalizes the CoinGecko public and Pro API.
package coingecko

import (
	"context"
	"errors"
	"net/http"
	"net/url"
	"os"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/molecule-dev/molecule/go/core/cryptoprices"
	"github.com/molecule-dev/molecule/go/core/httpclient"
	"github.com/molecule-dev/molecule/go/internal/marketwire"
	"github.com/molecule-dev/molecule/go/internal/vendorwire"
)

type Config struct {
	APIKey, BaseURL string
	Timeout         time.Duration
	Client          httpclient.Client
	Clock           func() time.Time
}

func (Config) String() string     { return "CoinGecko provider configuration" }
func (c Config) GoString() string { return c.String() }

type Provider struct {
	transport vendorwire.Transport
	key       string
	clock     func() time.Time
}

func (Provider) String() string     { return "CoinGecko crypto prices provider" }
func (p Provider) GoString() string { return p.String() }

var _ cryptoprices.Provider = (*Provider)(nil)

func New(config Config) (*Provider, error) {
	environmentURL := strings.TrimRight(os.Getenv("COINGECKO_BASE_URL"), "/")
	if config.BaseURL == "" {
		config.BaseURL = environmentURL
	}
	if config.APIKey == "" {
		endpoint, err := url.Parse(config.BaseURL)
		trusted := config.BaseURL == "" || strings.TrimRight(config.BaseURL, "/") == environmentURL ||
			err == nil && endpoint.Scheme == "https" && strings.EqualFold(endpoint.Hostname(), "pro-api.coingecko.com")
		if trusted {
			config.APIKey = os.Getenv("COINGECKO_API_KEY")
		}
	}
	if config.BaseURL == "" {
		config.BaseURL = "https://api.coingecko.com/api/v3"
		if config.APIKey != "" {
			config.BaseURL = "https://pro-api.coingecko.com/api/v3"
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

func read[T any](ctx context.Context, p *Provider, path string, params url.Values) (T, error) {
	header := make(http.Header)
	if p.key != "" {
		header.Set("X-Cg-Pro-Api-Key", p.key)
	}
	value, headers, err := vendorwire.Read[T](ctx, p.transport, path, params, header, cryptoprices.ErrUpstream, cryptoprices.ErrRateLimit)
	if errors.Is(err, cryptoprices.ErrRateLimit) {
		err = &cryptoprices.RateLimitError{RetryAfter: vendorwire.RetryAfter(headers.Get("Retry-After"), p.clock())}
	}
	return value, err
}

func (p *Provider) List(ctx context.Context, options cryptoprices.ListOptions) ([]cryptoprices.MarketRow, error) {
	currency := marketwire.Currency(options.VSCurrency)
	limit, page, order := options.Limit, max(1, options.Page), "market_cap_desc"
	if limit <= 0 {
		limit = 100
	}
	if options.MarketCapAscend {
		order = "market_cap_asc"
	}
	query := url.Values{"vs_currency": {currency}, "order": {order}, "per_page": {strconv.Itoa(min(limit, 250))},
		"page": {strconv.Itoa(page)}, "sparkline": {"false"}, "price_change_percentage": {"24h"}}
	type row struct {
		ID, Symbol, Name string
		Price            float64  `json:"current_price"`
		Rank             *int     `json:"market_cap_rank"`
		Change           *float64 `json:"price_change_percentage_24h"`
		Updated          string   `json:"last_updated"`
	}
	data, err := read[[]row](ctx, p, "/coins/markets", query)
	if err != nil {
		return nil, err
	}
	result := make([]cryptoprices.MarketRow, 0, len(data))
	for _, row := range data {
		result = append(result, cryptoprices.MarketRow{Symbol: row.Symbol, Name: row.Name, Rank: row.Rank,
			Quote: cryptoprices.Quote{ID: row.ID, VSCurrency: currency, Price: row.Price, Change24h: row.Change, AsOf: marketwire.Timestamp(p.clock, row.Updated)},
		})
	}
	return result, nil
}

func (p *Provider) Quote(ctx context.Context, id, currency string) (cryptoprices.Quote, error) {
	currency = marketwire.Currency(currency)
	query := url.Values{"ids": {id}, "vs_currencies": {currency}, "include_24hr_change": {"true"}, "include_last_updated_at": {"true"}}
	data, err := read[map[string]map[string]*float64](ctx, p, "/simple/price", query)
	if err != nil {
		return cryptoprices.Quote{}, err
	}
	row := data[id]
	if row[currency] == nil {
		return cryptoprices.Quote{}, cryptoprices.ErrNoPrice
	}
	when := p.clock().UTC()
	if updated := row["last_updated_at"]; updated != nil {
		when = time.UnixMilli(int64(*updated * 1000)).UTC()
	}
	return cryptoprices.Quote{ID: id, VSCurrency: currency, Price: *row[currency], Change24h: row[currency+"_24h_change"], AsOf: when}, nil
}

func (p *Provider) Historical(ctx context.Context, id string, days int, currency string) ([]cryptoprices.Point, error) {
	if days <= 0 {
		return nil, cryptoprices.ErrWindow
	}
	type chart struct{ Prices [][]*float64 }
	query := url.Values{"vs_currency": {marketwire.Currency(currency)}, "days": {strconv.Itoa(days)}}
	data, err := read[chart](ctx, p, "/coins/"+url.PathEscape(id)+"/market_chart", query)
	if err != nil {
		return nil, err
	}
	result := make([]cryptoprices.Point, 0, len(data.Prices))
	for _, point := range data.Prices {
		if len(point) == 2 && point[0] != nil && point[1] != nil {
			result = append(result, cryptoprices.Point{Time: time.UnixMilli(int64(*point[0])).UTC(), Price: *point[1]})
		}
	}
	slices.SortStableFunc(result, func(a, b cryptoprices.Point) int { return a.Time.Compare(b.Time) })
	return result, nil
}

func (p *Provider) Symbols(ctx context.Context) ([]string, error) {
	data, err := read[[]struct{ ID string }](ctx, p, "/coins/list", nil)
	if err != nil {
		return nil, err
	}
	result := make([]string, 0, len(data))
	for _, row := range data {
		result = append(result, row.ID)
	}
	return result, nil
}

func (p *Provider) Stats(ctx context.Context, id, currency string) (cryptoprices.Stats, error) {
	currency = marketwire.Currency(currency)
	type detail struct {
		Updated string `json:"last_updated"`
		Market  struct {
			Price       map[string]*float64 `json:"current_price"`
			MarketCap   map[string]*float64 `json:"market_cap"`
			Volume      map[string]*float64 `json:"total_volume"`
			Change      *float64            `json:"price_change_percentage_24h"`
			Circulating *float64            `json:"circulating_supply"`
			Total       *float64            `json:"total_supply"`
			Updated     string              `json:"last_updated"`
		} `json:"market_data"`
	}
	query := url.Values{"localization": {"false"}, "tickers": {"false"}, "market_data": {"true"}, "community_data": {"false"},
		"developer_data": {"false"}, "sparkline": {"false"}}
	data, err := read[detail](ctx, p, "/coins/"+url.PathEscape(id), query)
	if err != nil {
		return cryptoprices.Stats{}, err
	}
	market := data.Market
	if market.Price[currency] == nil {
		return cryptoprices.Stats{}, cryptoprices.ErrNoPrice
	}
	return cryptoprices.Stats{Quote: cryptoprices.Quote{ID: id, VSCurrency: currency, Price: *market.Price[currency], Change24h: market.Change,
		AsOf: marketwire.Timestamp(p.clock, market.Updated, data.Updated)}, MarketCap: market.MarketCap[currency], Volume24h: market.Volume[currency],
		CirculatingSupply: market.Circulating, TotalSupply: market.Total}, nil
}
