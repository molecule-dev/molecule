package conformance_test

import (
	"crypto/rand"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/equityprices/alphavantage"
	"github.com/molecule-dev/molecule/go/bonds/equityprices/polygon"
	"github.com/molecule-dev/molecule/go/core/equityprices"
	"github.com/molecule-dev/molecule/go/core/secrets"
)

func TestAlphaVantageWire(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		params := r.URL.Query()
		if r.URL.Path != "/query" || params.Get("apikey") != "fixture" || r.Header.Get("Accept") != "application/json" {
			t.Error("Alpha Vantage request did not match its contract")
			w.WriteHeader(400)
			return
		}
		switch params.Get("function") {
		case "GLOBAL_QUOTE":
			if params.Get("symbol") == "LIMITED" {
				_, _ = w.Write([]byte(`{"Information":"Thank you for using Alpha Vantage. Rate limit reached."}`))
				return
			}
			_, _ = w.Write([]byte(`{"Global Quote":{"01. symbol":"AAPL","05. price":"145.25","07. latest trading day":"2025-01-02"}}`))
		case "OVERVIEW":
			_, _ = w.Write([]byte(`{"Symbol":"AAPL","MarketCapitalization":"123000","PERatio":"NaN","EPS":"2","DividendYield":"None","Currency":"USD"}`))
		case "SYMBOL_SEARCH":
			if params.Get("keywords") != "Apple & Co" {
				t.Error("Alpha Vantage search query changed in transport")
			}
			_, _ = w.Write([]byte(`{"bestMatches":[{"1. symbol":"AAPL","2. name":"Apple","4. region":"United States","8. currency":"USD"}]}`))
		case "TIME_SERIES_INTRADAY":
			if params.Get("interval") != "60min" || params.Get("outputsize") != "compact" {
				t.Error("Alpha Vantage one-day range incorrectly mapped")
			}
			_, _ = w.Write([]byte(`{"Time Series (60min)":{"2025-01-02 16:00:00":{"4. close":"145.25"},"2025-01-02 09:00:00":{"4. close":"140.5"},"2025-01-02 08:00:00":{"4. close":"None"}}}`))
		default:
			t.Error("Alpha Vantage requested an unexpected function")
			w.WriteHeader(404)
		}
	}))
	defer srv.Close()
	provider, err := alphavantage.New(alphavantage.Config{BaseURL: srv.URL, APIKey: "fixture"})
	if err != nil {
		t.Fatal(err)
	}
	checkEquity(t, provider)
	if _, err = provider.Quote(t.Context(), "LIMITED"); !errors.Is(err, equityprices.ErrRateLimited) {
		t.Fatal("HTTP-200 rate limit response was accepted")
	}
}

func TestPolygonWire(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		params := r.URL.Query()
		if params.Get("apiKey") != "fixture" || r.Header.Get("Accept") != "application/json" {
			t.Error("Polygon request did not match its contract")
			w.WriteHeader(400)
			return
		}
		switch r.URL.Path {
		case "/v2/last/trade/AAPL":
			_, _ = w.Write([]byte(`{"status":"DELAYED","ticker":"AAPL","results":{"p":145.25,"t":1735776000000000000}}`))
		case "/v2/last/trade/LIMITED":
			w.Header().Set("Retry-After", "1.1")
			w.WriteHeader(429)
		case "/v2/aggs/ticker/AAPL/range/5/minute/2025-01-01/2025-01-02":
			if params.Get("adjusted") != "true" || params.Get("sort") != "asc" || params.Get("limit") != "5000" {
				t.Error("Polygon range parameters changed")
			}
			_, _ = w.Write([]byte(`{"status":"OK","results":[{"c":140.5,"t":1735776000000},{"c":145.25,"t":1735776001000},{"c":4}]}`))
		case "/v3/reference/tickers":
			if params.Get("search") != "Apple & Co" || params.Get("market") != "stocks" {
				t.Error("Polygon search parameters changed")
			}
			_, _ = w.Write([]byte(`{"status":"OK","results":[{"ticker":"AAPL","name":"Apple","primary_exchange":"XNAS","currency_name":"usd"}]}`))
		case "/v3/reference/tickers/AAPL":
			_, _ = w.Write([]byte(`{"status":"OK","results":{"ticker":"AAPL","market_cap":123000,"currency_name":"usd"}}`))
		case "/vX/reference/financials":
			if params.Get("ticker") != "AAPL" || params.Get("limit") != "1" {
				t.Error("Polygon fundamentals query changed")
			}
			_, _ = w.Write([]byte(`{"status":"OK","results":[{"financials":{"income_statement":{"basic_earnings_per_share":{"value":3},"diluted_earnings_per_share":{"value":2}}}}]}`))
		case "/v3/reference/exchanges":
			_, _ = w.Write([]byte(`{"status":"OK","results":[{"type":"exchange","acronym":"NASDAQ"},{"type":"TRF","mic":"FILTERED"},{"type":"exchange","mic":"NASDAQ"}]}`))
		default:
			t.Error("Polygon requested an unexpected path")
			w.WriteHeader(404)
		}
	}))
	defer srv.Close()
	provider, err := polygon.New(polygon.Config{BaseURL: srv.URL, APIKey: "fixture", Clock: func() time.Time {
		return time.Date(2025, 1, 2, 0, 0, 0, 0, time.UTC)
	}})
	if err != nil {
		t.Fatal(err)
	}
	checkEquity(t, provider)
	fundamentals, err := provider.Fundamentals(t.Context(), "AAPL")
	if err != nil || fundamentals.PERatio == nil || *fundamentals.PERatio != 145.25/2 {
		t.Fatalf("Polygon P/E derivation failed: %v", err)
	}
	if exchanges, err := provider.Exchanges(t.Context()); err != nil || !slices.Equal(exchanges, []string{"NASDAQ"}) {
		t.Fatalf("Polygon exchange did not filter and deduplicate: %v", err)
	}
	var rate *polygon.RateLimitError
	if _, err := provider.Quote(t.Context(), "LIMITED"); !errors.As(err, &rate) || !errors.Is(err, equityprices.ErrRateLimited) ||
		rate.RetryAfter == nil || *rate.RetryAfter != 2*time.Second {
		t.Fatal("Polygon rate limit lost its retry hint")
	}
}

func checkEquity(t *testing.T, provider equityprices.Provider) {
	t.Helper()
	ctx := t.Context()
	quote, err := provider.Quote(ctx, "AAPL")
	if err != nil || quote.Symbol != "AAPL" || quote.Price != 145.25 || quote.Currency != "USD" || quote.Time.Format(time.DateOnly) != "2025-01-02" {
		t.Fatalf("quote normalization failed: %v", err)
	}
	bars, err := provider.Historical(ctx, "AAPL", equityprices.Day)
	if err != nil || len(bars) != 2 || !bars[0].Time.Before(bars[1].Time) || bars[1].Close != 145.25 {
		t.Fatalf("historical bars did not normalize in chronological order: %v", err)
	}
	if _, err := provider.Historical(ctx, "AAPL", "invalid"); !errors.Is(err, equityprices.ErrUnsupportedRange) {
		t.Fatal("invalid historical range was accepted")
	}
	matches, err := provider.Search(ctx, "Apple & Co")
	if err != nil || len(matches) != 1 || matches[0].Symbol != "AAPL" || matches[0].Currency != "USD" {
		t.Fatalf("symbol matches did not normalize: %v", err)
	}
	stats, err := provider.Fundamentals(ctx, "AAPL")
	if err != nil || stats.EPS == nil || *stats.EPS != 2 || stats.MarketCap == nil || *stats.MarketCap != 123000 || stats.Currency != "USD" {
		t.Fatalf("fundamentals did not normalize: %v", err)
	}
	if exchanges, err := provider.Exchanges(ctx); err != nil || !slices.Contains(exchanges, "NASDAQ") {
		t.Fatalf("missing exchange: %v", err)
	}
}

func TestEquityVendorsLive(t *testing.T) {
	if os.Getenv("MOLECULE_TEST_LIVE_MARKETS") != "1" {
		t.Skip("set MOLECULE_TEST_LIVE_MARKETS=1 for bounded market data verification")
	}
	for _, fixture := range []struct {
		name, binding string
		configure     func() (equityprices.Provider, error)
	}{
		{"alpha-vantage", "ALPHA_VANTAGE_API_KEY", func() (equityprices.Provider, error) {
			return alphavantage.New(alphavantage.Config{})
		}},
		{"polygon", "POLYGON_API_KEY", func() (equityprices.Provider, error) {
			return polygon.New(polygon.Config{})
		}},
	} {
		t.Run(fixture.name, func(t *testing.T) {
			t.Parallel()
			if os.Getenv(fixture.binding) == "" {
				t.Skip("credential binding is absent")
			}
			provider, err := fixture.configure()
			if err != nil {
				t.Fatal("configured endpoint rejected")
			}
			matches, err := provider.Search(t.Context(), "AAPL")
			if err != nil || !slices.ContainsFunc(matches, func(match equityprices.Match) bool { return match.Symbol == "AAPL" }) {
				t.Fatalf("live AAPL symbol discovery failed: %v", err)
			}
		})
	}
}

func TestEquityProviderScopedEnvironmentAndRedaction(t *testing.T) {
	for _, entry := range []struct {
		name, prefix, parameter, quote string
		new                            func(string) (equityprices.Provider, error)
		definitions                    func() []secrets.Definition
		sanitize                       func(string) string
	}{
		{"alpha-vantage", "ALPHA_VANTAGE", "apikey", `{"Global Quote":{"01. symbol":"GO","05. price":"4.5","07. latest trading day":"2026-05-04"}}`,
			func(endpoint string) (equityprices.Provider, error) {
				return alphavantage.New(alphavantage.Config{BaseURL: endpoint})
			}, alphavantage.SecretDefinitions, alphavantage.SanitizeURL},
		{"polygon", "POLYGON", "apiKey", `{"status":"DELAYED","ticker":"GO","results":{"p":4.5,"t":1735776000000000000}}`,
			func(endpoint string) (equityprices.Provider, error) {
				return polygon.New(polygon.Config{BaseURL: endpoint})
			}, polygon.SecretDefinitions, polygon.SanitizeURL},
	} {
		t.Run(entry.name, func(t *testing.T) {
			key := rand.Text()
			var calls atomic.Int32
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				calls.Add(1)
				if r.URL.Query().Get(entry.parameter) != key || !strings.HasPrefix(r.URL.Path, "/go-markets/") {
					t.Error("provider did not scope its credential to the configured endpoint")
				}
				_, _ = w.Write([]byte(entry.quote))
			}))
			defer server.Close()
			t.Setenv(entry.prefix+"_BASE_URL", server.URL+"/go-markets")
			t.Setenv(entry.prefix+"_API_KEY", key)
			provider, err := entry.new("")
			if err != nil {
				t.Fatal(err)
			}
			if point, err := provider.Quote(t.Context(), "GO"); err != nil || point.Price != 4.5 || calls.Load() != 1 {
				t.Fatal("configured data provider credential did not result in a valid quote")
			}
			other, err := entry.new(server.URL + "/go-unrelated")
			if err != nil {
				t.Fatal(err)
			}
			if _, err := other.Quote(t.Context(), "GO"); !errors.Is(err, equityprices.ErrMissingKey) || calls.Load() != 1 {
				t.Fatal("a separate endpoint reused the configured provider credential")
			}
			raw := server.URL + "?APIKEY=" + key + "&symbol=GO&%61piKey=" + key
			display := fmt.Sprintf("%#v %v %+v", provider, provider, provider)
			if redacted := entry.sanitize(raw); strings.Contains(redacted+display, key) || strings.Count(redacted, "REDACTED") != 2 || !strings.Contains(redacted, "symbol=GO") {
				t.Fatal("provider output did not redact its credentials")
			}
			svc := secrets.New(nil)
			if err := svc.Register(entry.definitions()...); err != nil {
				t.Fatal(err)
			}
			report, err := svc.Report(t.Context(), nil)
			if err != nil || !report.OK || len(report.Entries) != 1 || !report.Entries[0].Required {
				t.Fatal("provider credential was missing from the startup report")
			}
		})
	}
}
