package openexchange

import (
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"slices"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/cache/memory"
	"github.com/molecule-dev/molecule/go/core/fxrates"
)

func TestOpenExchangeContract(t *testing.T) {
	date := time.Date(2026, 12, 4, 0, 0, 0, 0, time.UTC)
	var latest, historical, currencies atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != "GET" || r.URL.Query().Get("app_id") != "go-app-id" || r.Header.Get("Accept") != "application/json" {
			t.Error("OpenExchange request did not use the documented credential and format")
		}
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/api/latest.json":
			latest.Add(1)
			if r.URL.Query().Get("base") != "USD" {
				t.Error("OpenExchange did not request the configured pivot")
			}
			fmt.Fprintf(w, `{"timestamp":%d,"base":"USD","rates":{"EUR":0.9,"JPY":150.0,"CAD":0,"BAD_LONG":1}}`, date.Unix())
		case "/api/historical/2026-12-04.json":
			historical.Add(1)
			fmt.Fprintf(w, `{"timestamp":%d,"base":"USD","rates":{"EUR":0.8}}`, date.Add(23*time.Hour).Unix())
		case "/api/currencies.json":
			currencies.Add(1)
			fmt.Fprint(w, `{"USD":"US Dollar","JPY":"Japanese Yen","EUR":"Euro"}`)
		default:
			w.WriteHeader(http.StatusTooManyRequests)
		}
	}))
	defer server.Close()
	shared, err := memory.New(memory.Config{})
	if err != nil {
		t.Fatal(err)
	}
	defer shared.Close()
	config := Config{AppID: "go-app-id", BaseURL: server.URL + "/api", Cache: shared}
	first, err := New(config)
	if err != nil {
		t.Fatal(err)
	}
	var wg sync.WaitGroup
	for range 8 {
		wg.Go(func() {
			snapshot, err := first.Daily(t.Context(), fxrates.Options{})
			if err != nil || len(snapshot.Rates) != 3 || snapshot.Rates["USD"] != 1 || snapshot.Rates["EUR"] != 0.9 {
				t.Error("provider did not normalize the latest snapshot")
				return
			}
			snapshot.Rates["EUR"] = 0
		})
	}
	wg.Wait()
	second, err := New(config)
	if err != nil {
		t.Fatal(err)
	}
	if rate, err := second.GetRate(t.Context(), "USD", "EUR", fxrates.Options{}); err != nil || rate != 0.9 || latest.Load() != 1 {
		t.Fatal("distributed/in-process cache did not safely reuse the latest rate")
	}
	if amount, err := second.Convert(t.Context(), 123, "USD", "JPY", fxrates.Options{}); err != nil || amount != 18450 {
		t.Fatal("the conversion changed the caller's chosen unit scale")
	}
	snapshot, err := SnapshotFromBody(Response{Timestamp: date.Unix(), Pivot: "USD", Rates: map[string]float64{"USD": 4, "JPY": 150, "CAD": -1}})
	if err != nil || snapshot.Rates["USD"] != 1 || len(snapshot.Rates) != 2 {
		t.Fatal("snapshot parsing must force its pivot and reject an invalid quote")
	}
	if result, err := ComputeRate(snapshot, "USD", "JPY"); err != nil || result != 150 {
		t.Fatal("the public rate helper lost the upstream ratio")
	}
	if rate, err := second.GetRate(t.Context(), "USD", "EUR", fxrates.Options{AsOf: date}); err != nil || rate != 0.8 || historical.Load() != 1 {
		t.Fatal("historical date selection did not match the requested UTC day")
	}
	for range 2 {
		if codes, err := second.Currencies(t.Context()); err != nil || !slices.Equal(codes, []string{"EUR", "JPY", "USD"}) || currencies.Load() != 1 {
			t.Fatal("supported currencies were not sorted or cached")
		}
	}
	if _, err := second.Daily(t.Context(), fxrates.Options{AsOf: date.AddDate(0, 0, -1)}); !errors.Is(err, fxrates.ErrRateLimit) {
		t.Fatal("provider did not classify a rate limit")
	}
}

func TestOpenExchangeCredentialScopeAndRedirects(t *testing.T) {
	var hits, redirects atomic.Int32
	tripwire := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		redirects.Add(1)
		w.WriteHeader(http.StatusNoContent)
	}))
	t.Cleanup(tripwire.Close)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits.Add(1)
		var eur float64
		switch r.URL.Query().Get("app_id") {
		case "go-account-one":
			eur = 0.75
		case "go-account-two":
			eur = 0.95
		case "go-redirect-attempt":
			http.Redirect(w, r, tripwire.URL+"/go-redirect", http.StatusTemporaryRedirect)
			return
		default:
			t.Error("an unexpected credential reached the consented fixture")
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		fmt.Fprintf(w, `{"timestamp":1796760000,"base":"USD","rates":{"EUR":%f}}`, eur)
	}))
	t.Cleanup(server.Close)
	t.Setenv("OPENEXCHANGE_FX_BASE_URL", server.URL)
	t.Setenv("OPENEXCHANGE_APP_ID", "")
	shared, err := memory.New(memory.Config{})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = shared.Close() })
	provider, err := NewFromEnv(Config{Cache: shared})
	if err != nil {
		t.Fatal(err)
	}
	ctx := t.Context()
	if _, err := provider.Daily(ctx, fxrates.Options{}); !errors.Is(err, fxrates.ErrMissingKey) || hits.Load() != 0 {
		t.Fatal("the provider sent a request with a missing app ID")
	}
	for _, test := range []struct {
		account string
		quote   float64
	}{{"go-account-one", 0.75}, {"go-account-two", 0.95}, {"go-account-one", 0.75}} {
		t.Setenv("OPENEXCHANGE_APP_ID", test.account)
		if rate, err := provider.GetRate(ctx, "USD", "EUR", fxrates.Options{}); err != nil || rate != test.quote {
			t.Fatal("a credential switch reused another account's cached snapshot")
		}
	}
	if hits.Load() != 2 {
		t.Fatal("the credential-scoped cache did not reuse its own snapshot")
	}
	redirect, err := NewFromEnv(Config{AppID: "go-redirect-attempt", DisableLocalCache: true})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := redirect.Daily(ctx, fxrates.Options{}); !errors.Is(err, fxrates.ErrUpstream) || redirects.Load() != 0 {
		t.Fatal("an authentication query could be forwarded to a redirected endpoint")
	}
	definitions := SecretDefinitions()
	if len(definitions) != 1 || definitions[0].Key != "OPENEXCHANGE_APP_ID" || definitions[0].Required == nil || !*definitions[0].Required {
		t.Fatal("the provider did not declare its app ID binding")
	}
}

func TestOpenExchangeRatesCredentialLive(t *testing.T) {
	if os.Getenv("MOLECULE_TEST_FX_VENDOR") != "1" || os.Getenv("OPENEXCHANGE_APP_ID") == "" {
		t.Skip("requires an opted-in OpenExchangeRates credential")
	}
	svc, err := New(Config{})
	if err != nil {
		t.Fatal("could not initialize OpenExchangeRates")
	}
	latest, err := svc.Daily(t.Context(), fxrates.Options{})
	if err != nil {
		t.Fatalf("authenticated latest rates failed: %v", err)
	}
	if latest.Pivot != "USD" || len(latest.Rates) < 20 || latest.Rates["EUR"] <= 0 || latest.Rates["JPY"] <= 0 {
		t.Fatal("authenticated API did not return USD reference rates")
	}
	date := latest.AsOf.AddDate(0, 0, -7)
	historical, err := svc.Daily(t.Context(), fxrates.Options{AsOf: date})
	if err != nil || historical.AsOf.UTC().Format(time.DateOnly) != date.UTC().Format(time.DateOnly) || historical.Rates["EUR"] <= 0 {
		t.Fatalf("authenticated historical FX snapshot failed: %v", err)
	}
	if codes, err := svc.Currencies(t.Context()); err != nil || !slices.Contains(codes, "EUR") || !slices.Contains(codes, "JPY") {
		t.Fatalf("authenticated currency listing failed: %v", err)
	}
}
