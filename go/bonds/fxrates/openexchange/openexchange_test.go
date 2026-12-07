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
