package conformance_test

import (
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

	"github.com/molecule-dev/molecule/go/bonds/cryptoprices/coingecko"
	"github.com/molecule-dev/molecule/go/bonds/cryptoprices/coinmarketcap"
	"github.com/molecule-dev/molecule/go/core/cryptoprices"
)

func TestCoinGeckoWire(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("X-Cg-Pro-Api-Key") != "fixture" {
			t.Error("CoinGecko authentication header missing")
			w.WriteHeader(401)
			return
		}
		params := r.URL.Query()
		switch r.URL.Path {
		case "/api/v3/coins/markets":
			if params.Get("per_page") != "10" || params.Get("page") != "2" || params.Get("order") != "market_cap_asc" || params.Get("vs_currency") != "usd" {
				t.Error("CoinGecko list parameters did not round-trip")
			}
			_, _ = w.Write([]byte(`[{"id":"bitcoin","name":"Bitcoin","symbol":"btc","current_price":123,"market_cap_rank":1,"price_change_percentage_24h":1.5,"last_updated":"2025-01-02T00:00:00Z"}]`))
		case "/api/v3/simple/price":
			if params.Get("ids") == "limited" {
				w.Header().Set("Retry-After", "7")
				w.WriteHeader(429)
				return
			}
			if params.Get("ids") != "bitcoin" || params.Get("vs_currencies") != "usd" || params.Get("include_24hr_change") != "true" || params.Get("include_last_updated_at") != "true" {
				t.Error("CoinGecko quote parameters did not round-trip")
			}
			_, _ = w.Write([]byte(`{"bitcoin":{"usd":123,"usd_24h_change":1.5,"last_updated_at":1735776000}}`))
		case "/api/v3/coins/bitcoin/market_chart":
			if params.Get("days") != "2" || params.Get("vs_currency") != "usd" {
				t.Error("CoinGecko historical parameters did not round-trip")
			}
			_, _ = w.Write([]byte(`{"prices":[[1735776000000,123],[1735689600000,120],[1735689600000],[null,120],[1735689600000,null]]}`))
		case "/api/v3/coins/bitcoin":
			if params.Get("market_data") != "true" || params.Get("tickers") != "false" {
				t.Error("CoinGecko stats selected the wrong fields")
			}
			_, _ = w.Write([]byte(`{"market_data":{"current_price":{"usd":123},"market_cap":{"usd":12345},"circulating_supply":100,"total_supply":null,"last_updated":"2025-01-02T00:00:00Z"}}`))
		case "/api/v3/coins/list":
			_, _ = w.Write([]byte(`[{"id":"bitcoin","symbol":"btc"}]`))
		default:
			t.Error("CoinGecko used an unexpected path")
			w.WriteHeader(404)
		}
	}))
	defer srv.Close()
	provider, err := coingecko.New(coingecko.Config{BaseURL: srv.URL + "/api/v3", APIKey: "fixture"})
	if err != nil {
		t.Fatal(err)
	}
	contract(t, provider, "bitcoin")
	var rate *cryptoprices.RateLimitError
	if _, err = provider.Quote(t.Context(), "limited", ""); !errors.As(err, &rate) || rate.RetryAfter == nil || *rate.RetryAfter != 7*time.Second {
		t.Fatal("CoinGecko lost its retry hint")
	}
}

func TestCoinMarketCapWire(t *testing.T) {
	const row = `{"id":1,"symbol":"BTC","name":"Bitcoin","cmc_rank":1,"circulating_supply":100,"quote":{"USD":{"price":123,"market_cap":12345,"percent_change_24h":1.5,"last_updated":"2025-01-02T00:00:00Z"}}}`
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("X-CMC_PRO_API_KEY") != "fixture" {
			t.Error("CoinMarketCap authentication header missing")
			w.WriteHeader(401)
			return
		}
		params := r.URL.Query()
		if params.Get("convert") != "USD" {
			t.Error("CoinMarketCap quote currency must be uppercase")
		}
		switch r.URL.Path {
		case "/v1/cryptocurrency/listings/latest":
			if (params.Get("start") != "11" || params.Get("limit") != "10" || params.Get("sort_dir") != "asc") &&
				(params.Get("start") != "1" || params.Get("limit") != "5000") {
				t.Error("CoinMarketCap pagination parameters changed")
			}
			_, _ = w.Write([]byte(`{"data":[` + row + `]}`))
		case "/v1/cryptocurrency/quotes/latest":
			switch params.Get("symbol") {
			case "LIMITED":
				w.Header().Set("Retry-After", "Thu, 02 Jan 2025 00:00:04 GMT")
				w.WriteHeader(http.StatusTooManyRequests)
				return
			case "MALFORMED":
				_, _ = w.Write([]byte(`{"status":{"error_code":0}}`))
				return
			case "UNKNOWN":
				_, _ = w.Write([]byte(`{"data":{}}`))
				return
			}
			if params.Get("symbol") == "BTC" {
				_, _ = w.Write([]byte(`{"data":{"BTC":[` + row + `]}}`))
				return
			}
			if params.Get("id") != "1" || params.Get("symbol") != "" {
				t.Error("numeric CoinMarketCap IDs must use the id parameter")
			}
			_, _ = w.Write([]byte(`{"data":{"1":` + row + `}}`))
		case "/v1/cryptocurrency/quotes/historical":
			if params.Get("time_start") != "2024-12-31T00:00:00.000Z" || params.Get("time_end") != "2025-01-02T00:00:00.000Z" || params.Get("id") != "1" {
				t.Error("CoinMarketCap historical window changed")
			}
			_, _ = w.Write([]byte(`{"data":{"1":{"quotes":[{"timestamp":"2025-01-02T00:00:00Z","quote":{"USD":{"price":123}}},{"timestamp":"2025-01-01T00:00:00Z","quote":{"USD":{"price":120}}}]}}}`))
		default:
			t.Error("CoinMarketCap used an unexpected path")
			w.WriteHeader(404)
		}
	}))
	defer srv.Close()
	provider, err := coinmarketcap.New(coinmarketcap.Config{BaseURL: srv.URL + "/v1", APIKey: "fixture", Clock: func() time.Time {
		return time.Date(2025, 1, 2, 0, 0, 0, 0, time.UTC)
	}})
	if err != nil {
		t.Fatal(err)
	}
	contract(t, provider, "1")
	if quote, err := provider.Quote(t.Context(), "btc", "USD"); err != nil || quote.Price != 123 || quote.ID != "btc" {
		t.Fatalf("CoinMarketCap alternate symbol response failed: %v", err)
	}
	var rate *cryptoprices.RateLimitError
	if _, err = provider.Quote(t.Context(), "limited", ""); !errors.As(err, &rate) || rate.RetryAfter == nil || *rate.RetryAfter != 4*time.Second {
		t.Fatal("CoinMarketCap lost its rate limit retry date")
	}
	if _, err := provider.Quote(t.Context(), "malformed", ""); !errors.Is(err, cryptoprices.ErrUpstream) {
		t.Fatal("CoinMarketCap accepted a malformed success response")
	}
	if _, err := provider.Quote(t.Context(), "unknown", ""); !errors.Is(err, cryptoprices.ErrNoPrice) {
		t.Fatal("CoinMarketCap lost the missing-coin result")
	}
}

func contract(t *testing.T, provider cryptoprices.Provider, id string) {
	t.Helper()
	ctx := t.Context()
	list, err := provider.List(ctx, cryptoprices.ListOptions{Limit: 10, Page: 2, MarketCapAscend: true})
	if err != nil || len(list) != 1 || list[0].ID != id || list[0].Price != 123 || list[0].Rank == nil || *list[0].Rank != 1 {
		t.Fatalf("market listing contract failed: %v", err)
	}
	quote, err := provider.Quote(ctx, list[0].ID, "")
	if err != nil || quote.Price != 123 || quote.VSCurrency != "usd" || quote.AsOf.UnixMilli() != 1735776000000 || quote.Change24h == nil || *quote.Change24h != 1.5 {
		t.Fatalf("quote contract failed: %v", err)
	}
	bars, err := provider.Historical(ctx, id, 2, "")
	if err != nil || len(bars) != 2 || !bars[0].Time.Before(bars[1].Time) || bars[1].Price != 123 {
		t.Fatalf("chronological historical contract failed: %v", err)
	}
	stats, err := provider.Stats(ctx, id, "usd")
	if err != nil || stats.Price != 123 || stats.MarketCap == nil || *stats.MarketCap != 12345 || stats.Volume24h != nil || stats.TotalSupply != nil {
		t.Fatalf("nullable market stats contract failed: %v", err)
	}
	if symbols, err := provider.Symbols(ctx); err != nil || !slices.Equal(symbols, []string{id}) {
		t.Fatalf("symbol discovery contract failed: %v", err)
	}
}

func TestCryptoVendorsLive(t *testing.T) {
	if os.Getenv("MOLECULE_TEST_LIVE_MARKETS") != "1" {
		t.Skip("set MOLECULE_TEST_LIVE_MARKETS=1 for bounded market data verification")
	}
	for _, fixture := range []struct {
		name, binding, id string
		configure         func() (cryptoprices.Provider, error)
	}{
		{"coingecko", "COINGECKO_API_KEY", "bitcoin", func() (cryptoprices.Provider, error) {
			return coingecko.New(coingecko.Config{})
		}},
		{"coinmarketcap", "COINMARKETCAP_API_KEY", "1", func() (cryptoprices.Provider, error) {
			return coinmarketcap.New(coinmarketcap.Config{})
		}},
	} {
		t.Run(fixture.name, func(t *testing.T) {
			t.Parallel()
			if os.Getenv(fixture.binding) == "" && fixture.name != "coingecko" {
				t.Skip("credential binding is absent")
			}
			provider, err := fixture.configure()
			if err != nil {
				t.Fatal("configured endpoint rejected")
			}
			quote, err := provider.Quote(t.Context(), fixture.id, "usd")
			if err != nil || quote.ID != fixture.id || quote.Price <= 0 || quote.AsOf.IsZero() {
				t.Fatalf("live BTC quote failed: %v", err)
			}
			rows, err := provider.List(t.Context(), cryptoprices.ListOptions{Limit: 1})
			if err != nil || len(rows) != 1 || rows[0].ID == "" || rows[0].Price <= 0 {
				t.Fatal("live top-market listing did not conform to its requested size and shape")
			}
		})
	}
}

func TestCryptoCredentialScope(t *testing.T) {
	const token = "go-fixture-crypto-key"
	t.Setenv("COINGECKO_API_KEY", token)
	t.Setenv("COINMARKETCAP_API_KEY", token)
	t.Setenv("COINGECKO_BASE_URL", "")
	t.Setenv("COINMARKETCAP_BASE_URL", "")
	var requests, authenticated atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		requests.Add(1)
		switch r.URL.Path {
		case "/simple/price":
			if r.Header.Get("X-Cg-Pro-Api-Key") == token {
				authenticated.Add(1)
			}
			_, _ = w.Write([]byte(`{"bitcoin":{"usd":123}}`))
		case "/cryptocurrency/quotes/latest":
			if r.Header.Get("X-CMC_PRO_API_KEY") != token {
				t.Error("the environment-selected CoinMarketCap endpoint missed the synthetic credential")
			}
			authenticated.Add(1)
			_, _ = w.Write([]byte(`{"data":{"1":{"quote":{"USD":{"price":123}}}}}`))
		default:
			t.Error("unexpected crypto endpoint")
		}
	}))
	defer server.Close()
	gecko, err := coingecko.New(coingecko.Config{BaseURL: server.URL})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := gecko.Quote(t.Context(), "bitcoin", ""); err != nil || requests.Load() != 1 || authenticated.Load() != 0 {
		t.Fatal("anonymous CoinGecko probe forwarded an environment credential")
	}
	cmc, err := coinmarketcap.New(coinmarketcap.Config{BaseURL: server.URL})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := cmc.Quote(t.Context(), "1", ""); !errors.Is(err, cryptoprices.ErrMissingKey) || requests.Load() != 1 {
		t.Fatal("CoinMarketCap forwarded an environment credential to an explicitly different endpoint")
	}
	t.Setenv("COINGECKO_BASE_URL", server.URL+"/")
	t.Setenv("COINMARKETCAP_BASE_URL", server.URL+"/")
	gecko, geckoErr := coingecko.New(coingecko.Config{})
	cmc, cmcErr := coinmarketcap.New(coinmarketcap.Config{})
	if geckoErr != nil || cmcErr != nil {
		t.Fatal("environment-selected crypto endpoints were rejected")
	}
	if _, err := gecko.Quote(t.Context(), "bitcoin", ""); err != nil {
		t.Fatal("configured CoinGecko endpoint missed its credential")
	}
	if _, err := cmc.Quote(t.Context(), "1", ""); err != nil || authenticated.Load() != 2 || requests.Load() != 3 {
		t.Fatal("environment-selected endpoints did not use their scoped credentials")
	}
	if strings.Contains(fmt.Sprintf("%+v %#v %#v %#v", coingecko.Config{APIKey: token}, gecko, coinmarketcap.Config{APIKey: token}, cmc), token) {
		t.Fatal("crypto provider diagnostics exposed a credential")
	}
	definitions := coinmarketcap.SecretDefinitions()
	if len(definitions) != 1 || definitions[0].Key != "COINMARKETCAP_API_KEY" || definitions[0].Required == nil || !*definitions[0].Required {
		t.Fatal("CoinMarketCap did not declare its required credential")
	}
}
