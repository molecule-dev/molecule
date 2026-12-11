// Package iex implements the retired IEX Cloud equity prices protocol.
// Use an injected compatible endpoint for conformance or legacy fixtures.
package iex

import (
	"context"
	"errors"
	"net"
	"net/url"
	"os"
	"slices"
	"strings"
	"time"

	"golang.org/x/sync/errgroup"

	"github.com/molecule-dev/molecule/go/bonds/http/nethttp"
	"github.com/molecule-dev/molecule/go/core/equityprices"
	"github.com/molecule-dev/molecule/go/core/httpclient"
)

// Config chooses an injected endpoint, key and HTTP client.
type Config struct {
	BaseURL string
	APIKey  string
	Client  httpclient.Client
	Clock   func() time.Time
	Timeout time.Duration
}

func (Config) String() string     { return "IEX-compatible provider configuration" }
func (c Config) GoString() string { return c.String() }

// Provider implements IEX-compatible quote, chart, fundamentals, and search queries.
type Provider struct {
	base, key string
	client    httpclient.Client
	clock     func() time.Time
	timeout   time.Duration
}

func (Provider) String() string     { return "IEX-compatible equity prices provider" }
func (p Provider) GoString() string { return p.String() }

var _ equityprices.Provider = (*Provider)(nil)

var ErrRetiredEndpoint = errors.New("iex: configure an IEX-compatible endpoint for the retired service")

// New assembles an explicitly configured IEX-compatible provider.
func New(cfg Config) (*Provider, error) {
	environmentEndpoint := os.Getenv("IEX_BASE_URL")
	if cfg.BaseURL == "" {
		cfg.BaseURL = environmentEndpoint
	}
	if cfg.APIKey == "" && cfg.BaseURL == environmentEndpoint {
		cfg.APIKey = os.Getenv("IEX_API_KEY")
	}
	if cfg.Timeout < 0 {
		return nil, errors.New("iex: invalid timeout")
	}
	if cfg.Timeout == 0 {
		cfg.Timeout = 10 * time.Second
	}
	if cfg.Clock == nil {
		cfg.Clock = time.Now
	}
	provider := &Provider{key: cfg.APIKey, clock: cfg.Clock, timeout: cfg.Timeout}
	if cfg.BaseURL == "" {
		return provider, nil
	}
	endpoint, err := url.Parse(cfg.BaseURL)
	if err != nil || endpoint.User != nil || endpoint.Hostname() == "" || endpoint.RawQuery != "" || endpoint.ForceQuery || endpoint.Fragment != "" {
		return nil, errors.New("iex: invalid base URL")
	}
	host := strings.ToLower(endpoint.Hostname())
	ip := net.ParseIP(host)
	if endpoint.Scheme != "https" && (endpoint.Scheme != "http" || host != "localhost" && (ip == nil || !ip.IsLoopback())) {
		return nil, errors.New("iex: HTTPS is required outside loopback")
	}
	if host == "iexapis.com" || strings.HasSuffix(host, ".iexapis.com") {
		return provider, nil
	}
	if cfg.Client == nil {
		client, err := nethttp.New(nethttp.Config{BaseURL: cfg.BaseURL, Timeout: cfg.Timeout})
		if err != nil {
			return nil, err
		}
		cfg.Client = client
	}
	provider.base, provider.client = strings.TrimRight(cfg.BaseURL, "/"), cfg.Client
	return provider, nil
}

func read[T any](ctx context.Context, p *Provider, path string) (T, error) {
	var zero T
	if p.key == "" {
		return zero, equityprices.ErrMissingKey
	}
	if p.client == nil || p.base == "" {
		return zero, ErrRetiredEndpoint
	}
	body, response, err := httpclient.JSON[T](ctx, p.client, httpclient.Request{
		URL: p.base + path, Query: url.Values{"token": {p.key}}, Timeout: p.timeout,
	})
	switch {
	case err == nil:
		return body, nil
	case response.Status == 402 || response.Status == 429:
		return zero, equityprices.ErrRateLimited
	default:
		var failure *httpclient.Error
		if errors.As(err, &failure) {
			return zero, errors.Join(equityprices.ErrUpstream, &httpclient.Error{
				Code: failure.Code, Status: failure.Status, Timeout: failure.Timeout, Aborted: failure.Aborted,
			})
		}
		return zero, equityprices.ErrUpstream
	}
}

func (p *Provider) Quote(ctx context.Context, symbol string) (equityprices.Quote, error) {
	type quote struct {
		Symbol             string
		LatestPrice, Close *float64
		Currency           string
		LatestUpdate       *int64
		PrimaryExchange    string
	}
	body, err := read[quote](ctx, p, "/stock/"+url.PathEscape(symbol)+"/quote")
	if err != nil {
		return equityprices.Quote{}, err
	}
	price := body.LatestPrice
	if price == nil {
		price = body.Close
	}
	if price == nil {
		return equityprices.Quote{}, equityprices.ErrUpstream
	}
	if body.Symbol == "" {
		body.Symbol = symbol
	}
	if body.Currency == "" {
		body.Currency = "USD"
	}
	now := p.clock().UTC()
	if body.LatestUpdate != nil {
		now = time.UnixMilli(*body.LatestUpdate).UTC()
	}
	return equityprices.Quote{Symbol: body.Symbol, Price: *price, Currency: body.Currency, Time: now, Exchange: body.PrimaryExchange}, nil
}

func (p *Provider) Historical(ctx context.Context, symbol string, period equityprices.Range) ([]equityprices.Bar, error) {
	switch period {
	case equityprices.Day, equityprices.FiveDays, equityprices.Month, equityprices.Quarter,
		equityprices.HalfYear, equityprices.Year, equityprices.FiveYears, equityprices.Max:
	default:
		return nil, equityprices.ErrUnsupportedRange
	}
	type bar struct {
		Date, Minute string
		Close        *float64
	}
	body, err := read[[]bar](ctx, p, "/stock/"+url.PathEscape(symbol)+"/chart/"+string(period))
	if err != nil {
		return nil, err
	}
	result := make([]equityprices.Bar, 0, len(body))
	for _, item := range body {
		if item.Close == nil || item.Date == "" {
			continue
		}
		minute := item.Minute
		if minute == "" {
			minute = "00:00"
		}
		date, err := time.Parse(time.RFC3339, item.Date+"T"+minute+":00Z")
		if err == nil {
			result = append(result, equityprices.Bar{Time: date, Close: *item.Close})
		}
	}
	slices.SortFunc(result, func(a, b equityprices.Bar) int { return a.Time.Compare(b.Time) })
	return result, nil
}

func (p *Provider) Fundamentals(ctx context.Context, symbol string) (equityprices.Fundamentals, error) {
	type statistics struct {
		MarketCap     *float64 `json:"marketcap"`
		PERatio       *float64 `json:"peRatio"`
		EPS           *float64 `json:"ttmEPS"`
		DividendYield *float64
	}
	group, bounded := errgroup.WithContext(ctx)
	path := "/stock/" + url.PathEscape(symbol)
	var company struct{ Symbol string }
	var stats statistics
	group.Go(func() error {
		var err error
		company, err = read[struct{ Symbol string }](bounded, p, path+"/company")
		return err
	})
	group.Go(func() error {
		var err error
		stats, err = read[statistics](bounded, p, path+"/stats")
		return err
	})
	if err := group.Wait(); err != nil {
		return equityprices.Fundamentals{}, err
	}
	if company.Symbol != "" {
		symbol = company.Symbol
	}
	if stats.DividendYield != nil {
		yield := *stats.DividendYield / 100
		stats.DividendYield = &yield
	}
	return equityprices.Fundamentals{Symbol: symbol, MarketCap: stats.MarketCap,
		PERatio: stats.PERatio, EPS: stats.EPS, DividendYield: stats.DividendYield}, nil
}

func (p *Provider) Search(ctx context.Context, search string) ([]equityprices.Match, error) {
	type row struct{ Symbol, SecurityName, Exchange, Currency string }
	items, err := read[[]row](ctx, p, "/search/"+url.PathEscape(search))
	if err != nil {
		return nil, err
	}
	result := make([]equityprices.Match, 0, len(items))
	for _, item := range items {
		if item.Symbol == "" || item.SecurityName == "" {
			continue
		}
		result = append(result, equityprices.Match{Symbol: item.Symbol, Name: item.SecurityName, Exchange: item.Exchange, Currency: item.Currency})
	}
	return result, nil
}

func (p *Provider) Exchanges(context.Context) ([]string, error) {
	return []string{"NYSE", "NASDAQ", "AMEX", "BATS", "NYSE ARCA", "IEX", "OTC"}, nil
}
