// Package coinmarketcap normalizes CoinMarketCap Pro market data.
package coinmarketcap

import (
	"context"
	"encoding/json"
	"errors"
	"math"
	"net/http"
	"net/url"
	"os"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/molecule-dev/molecule/go/core/cryptoprices"
	"github.com/molecule-dev/molecule/go/core/httpclient"
	"github.com/molecule-dev/molecule/go/internal/marketwire"
	"github.com/molecule-dev/molecule/go/internal/vendorwire"
)

const listingLimit = 5000

type Config struct {
	APIKey, BaseURL string
	Timeout         time.Duration
	Client          httpclient.Client
	Clock           func() time.Time
}

func (Config) String() string     { return "CoinMarketCap provider configuration" }
func (c Config) GoString() string { return c.String() }

type Provider struct {
	transport vendorwire.Transport
	key       string
	clock     func() time.Time
}

func (Provider) String() string     { return "CoinMarketCap crypto prices provider" }
func (p Provider) GoString() string { return p.String() }

var _ cryptoprices.Provider = (*Provider)(nil)

func New(config Config) (*Provider, error) {
	environmentURL := strings.TrimRight(os.Getenv("COINMARKETCAP_BASE_URL"), "/")
	if config.BaseURL == "" {
		config.BaseURL = environmentURL
	}
	if config.BaseURL == "" {
		config.BaseURL = "https://pro-api.coinmarketcap.com/v1"
	}
	if config.APIKey == "" {
		endpoint, err := url.Parse(config.BaseURL)
		if err == nil && (strings.TrimRight(config.BaseURL, "/") == environmentURL ||
			endpoint.Scheme == "https" && strings.EqualFold(endpoint.Hostname(), "pro-api.coinmarketcap.com")) {
			config.APIKey = os.Getenv("COINMARKETCAP_API_KEY")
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
	var zero T
	if p.key == "" {
		return zero, cryptoprices.ErrMissingKey
	}
	header := make(http.Header)
	header.Set("X-CMC_PRO_API_KEY", p.key)
	type envelope struct {
		Data   *T
		Status struct {
			Code int `json:"error_code"`
		}
	}
	value, headers, err := vendorwire.Read[envelope](ctx, p.transport, "/cryptocurrency/"+path, params, header, cryptoprices.ErrUpstream, cryptoprices.ErrRateLimit)
	if errors.Is(err, cryptoprices.ErrRateLimit) {
		return zero, &cryptoprices.RateLimitError{RetryAfter: vendorwire.RetryAfter(headers.Get("Retry-After"), p.clock())}
	}
	if err != nil {
		return zero, err
	}
	if value.Status.Code != 0 || value.Data == nil {
		return zero, cryptoprices.ErrUpstream
	}
	return *value.Data, nil
}

type quote struct {
	Price       *float64
	Volume      *float64 `json:"volume_24h"`
	Change      *float64 `json:"percent_change_24h"`
	MarketCap   *float64 `json:"market_cap"`
	LastUpdated string   `json:"last_updated"`
}

type row struct {
	ID          int64
	Name        string
	Symbol      string
	Quote       map[string]quote
	Rank        *int     `json:"cmc_rank"`
	Circulating *float64 `json:"circulating_supply"`
	Total       *float64 `json:"total_supply"`
	LastUpdated string   `json:"last_updated"`
}

func quoteFor(quotes map[string]quote, currency string) quote {
	if entry, ok := quotes[strings.ToUpper(currency)]; ok {
		return entry
	}
	return quotes[currency]
}

var numericID = regexp.MustCompile(`^[0-9]+$`)

func lookup(id, currency string) url.Values {
	id = strings.TrimSpace(id)
	key := "symbol"
	if numericID.MatchString(id) {
		key = "id"
	} else {
		id = strings.ToUpper(id)
	}
	return url.Values{key: {id}, "convert": {strings.ToUpper(currency)}}
}

func first[T any](data map[string]json.RawMessage, id string) (T, bool, error) {
	key := strings.TrimSpace(id)
	raw := data[key]
	if len(raw) == 0 {
		raw = data[strings.ToUpper(key)]
	}
	var result T
	if len(raw) == 0 || string(raw) == "null" {
		return result, false, nil
	}
	if raw[0] == '[' {
		var values []T
		if json.Unmarshal(raw, &values) != nil {
			return result, false, cryptoprices.ErrUpstream
		}
		if len(values) == 0 {
			return result, false, nil
		}
		return values[0], true, nil
	}
	if json.Unmarshal(raw, &result) != nil {
		return result, false, cryptoprices.ErrUpstream
	}
	return result, true, nil
}

func listings(ctx context.Context, p *Provider, start, count int, currency, direction string) ([]row, error) {
	return read[[]row](ctx, p, "listings/latest", url.Values{
		"start": {strconv.Itoa(start)}, "limit": {strconv.Itoa(count)}, "convert": {strings.ToUpper(currency)},
		"sort": {"market_cap"}, "sort_dir": {direction},
	})
}

func (p *Provider) List(ctx context.Context, options cryptoprices.ListOptions) ([]cryptoprices.MarketRow, error) {
	currency := marketwire.Currency(options.VSCurrency)
	limit, page, order := options.Limit, max(1, options.Page), "desc"
	if limit <= 0 {
		limit = 100
	}
	limit = min(limit, listingLimit)
	if page-1 > (math.MaxInt-1)/limit {
		return nil, errors.New("coinmarketcap: page exceeds the supported range")
	}
	if options.MarketCapAscend {
		order = "asc"
	}
	data, err := listings(ctx, p, (page-1)*limit+1, limit, currency, order)
	if err != nil {
		return nil, err
	}
	result := make([]cryptoprices.MarketRow, 0, len(data))
	for _, row := range data {
		entry := quoteFor(row.Quote, currency)
		result = append(result, cryptoprices.MarketRow{Symbol: row.Symbol, Name: row.Name, Rank: row.Rank, Quote: cryptoprices.Quote{
			ID: strconv.FormatInt(row.ID, 10), VSCurrency: currency, Price: valueOrZero(entry.Price), Change24h: entry.Change,
			AsOf: marketwire.Timestamp(p.clock, entry.LastUpdated, row.LastUpdated),
		}})
	}
	return result, nil
}

func valueOrZero(value *float64) float64 {
	if value == nil {
		return 0
	}
	return *value
}

func (p *Provider) Quote(ctx context.Context, id, currency string) (cryptoprices.Quote, error) {
	stats, err := p.Stats(ctx, id, currency)
	return stats.Quote, err
}

func (p *Provider) Stats(ctx context.Context, id, currency string) (cryptoprices.Stats, error) {
	currency = marketwire.Currency(currency)
	data, err := read[map[string]json.RawMessage](ctx, p, "quotes/latest", lookup(id, currency))
	if err != nil {
		return cryptoprices.Stats{}, err
	}
	row, found, err := first[row](data, id)
	if err != nil {
		return cryptoprices.Stats{}, err
	}
	entry := quoteFor(row.Quote, currency)
	if !found || entry.Price == nil {
		return cryptoprices.Stats{}, cryptoprices.ErrNoPrice
	}
	return cryptoprices.Stats{Quote: cryptoprices.Quote{ID: id, VSCurrency: currency, Price: *entry.Price, Change24h: entry.Change,
		AsOf: marketwire.Timestamp(p.clock, entry.LastUpdated, row.LastUpdated)},
		MarketCap: entry.MarketCap, Volume24h: entry.Volume, CirculatingSupply: row.Circulating, TotalSupply: row.Total,
	}, nil
}

func (p *Provider) Historical(ctx context.Context, id string, days int, currency string) ([]cryptoprices.Point, error) {
	if days <= 0 || days > 36500 {
		return nil, cryptoprices.ErrWindow
	}
	if p.clock == nil {
		return nil, cryptoprices.ErrMissingKey
	}
	currency = marketwire.Currency(currency)
	query := lookup(id, currency)
	now := p.clock().UTC()
	const milliseconds = "2006-01-02T15:04:05.000Z"
	query.Set("time_start", now.AddDate(0, 0, -days).Format(milliseconds))
	query.Set("time_end", now.Format(milliseconds))
	data, err := read[map[string]json.RawMessage](ctx, p, "quotes/historical", query)
	if err != nil {
		return nil, err
	}
	type series struct {
		Quotes []struct {
			Timestamp string
			Quote     map[string]quote
		}
	}
	row, _, err := first[series](data, id)
	if err != nil {
		return nil, err
	}
	result := make([]cryptoprices.Point, 0, len(row.Quotes))
	for _, sample := range row.Quotes {
		entry := quoteFor(sample.Quote, currency)
		if timestamp, err := time.Parse(time.RFC3339Nano, sample.Timestamp); err == nil && entry.Price != nil {
			result = append(result, cryptoprices.Point{Time: timestamp.UTC(), Price: *entry.Price})
		}
	}
	slices.SortStableFunc(result, func(a, b cryptoprices.Point) int { return a.Time.Compare(b.Time) })
	return result, nil
}

func (p *Provider) Symbols(ctx context.Context) ([]string, error) {
	result := make([]string, 0)
	seen := make(map[int64]bool)
	for start := 1; start <= 100*listingLimit; start += listingLimit {
		rows, err := listings(ctx, p, start, listingLimit, "usd", "desc")
		if err != nil {
			return nil, err
		}
		before := len(result)
		for _, row := range rows {
			if row.ID > 0 && !seen[row.ID] {
				result = append(result, strconv.FormatInt(row.ID, 10))
				seen[row.ID] = true
			}
		}
		if len(rows) < listingLimit {
			return result, nil
		}
		if len(result) == before {
			break
		}
	}
	return nil, errors.New("coinmarketcap: symbol pagination did not terminate")
}
