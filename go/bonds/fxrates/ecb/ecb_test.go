package ecb

import (
	"errors"
	"fmt"
	"math"
	"net/http"
	"net/http/httptest"
	"os"
	"slices"
	"sync/atomic"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/cache/memory"
	"github.com/molecule-dev/molecule/go/core/fxrates"
)

const open = `<?xml version="1.0"?><gesmes:Envelope xmlns:gesmes="http://www.gesmes.org/xml/2002-08-01" xmlns="http://www.ecb.int/vocabulary/2002-08-01/eurofxref"><Cube>`
const close = `</Cube></gesmes:Envelope>`
const friday = `<Cube time="2026-12-04"><Cube currency="USD" rate="1.25"/><Cube currency="JPY" rate="150"/></Cube>`
const monday = `<Cube time="2026-12-07"><Cube currency="USD" rate="1.20"/><Cube currency="JPY" rate="145"/></Cube>`

func TestECBReferenceFeeds(t *testing.T) {
	var daily, historical atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/xml")
		switch r.URL.Path {
		case "/eurofxref-daily.xml":
			daily.Add(1)
			fmt.Fprint(w, open+monday+close)
		case "/eurofxref-hist-90d.xml":
			historical.Add(1)
			fmt.Fprint(w, open+friday+monday+close)
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer server.Close()
	client, err := New(Config{BaseURL: server.URL})
	if err != nil {
		t.Fatal(err)
	}
	date := time.Date(2026, 12, 6, 10, 0, 0, 0, time.FixedZone("go-east", 2*60*60))
	historicalRates, err := client.Daily(t.Context(), fxrates.Options{AsOf: date})
	if err != nil || historicalRates.Pivot != "EUR" || historicalRates.AsOf.Format(time.DateOnly) != "2026-12-04" || historicalRates.Rates["USD"] != 1.25 {
		t.Fatalf("weekend snapshot did not resolve to the previous publication: %v", err)
	}
	if rate, err := client.GetRate(t.Context(), "USD", "JPY", fxrates.Options{AsOf: date}); err != nil || rate != 120 || daily.Load() != 1 || historical.Load() != 1 {
		t.Fatal("cross-rate did not use the historical EUR pivot or the bounded cache")
	}
	if rate, err := ComputeRate(historicalRates, "EUR", "JPY"); err != nil || rate != 150 {
		t.Fatal("the published helper did not use the EUR pivot")
	}
	if _, err := ComputeRate(historicalRates, "GBP", "JPY"); !errors.Is(err, fxrates.ErrCurrency) {
		t.Fatal("a missing source quote was accepted")
	}
	for _, test := range []struct {
		amount   int64
		from, to string
		want     int64
	}{{125, "USD", "JPY", 15000}, {-2, "EUR", "USD", -2}, {2, "EUR", "USD", 3}} {
		if amount, err := client.Convert(t.Context(), test.amount, test.from, test.to, fxrates.Options{AsOf: date}); err != nil || amount != test.want {
			t.Fatal("ECB conversion did not preserve caller-selected units or half rounding")
		}
	}
	if _, err := client.Convert(t.Context(), math.MaxInt64, "USD", "JPY", fxrates.Options{AsOf: date}); !errors.Is(err, fxrates.ErrOverflow) {
		t.Fatal("an amount outside the reference API's exact integer range was rounded silently")
	}
	if currencies, err := client.Currencies(t.Context()); err != nil || !slices.Equal(currencies, []string{"EUR", "JPY", "USD"}) {
		t.Fatal("ECB supported currencies omitted its pivot")
	}
	if _, err := client.Daily(t.Context(), fxrates.Options{AsOf: date.AddDate(0, -6, 0)}); !errors.Is(err, fxrates.ErrSnapshot) {
		t.Fatal("missing dates outside the history window unexpectedly returned a snapshot")
	}
	for _, body := range []string{`<Envelope><Cube/></Envelope>`, open + `<Cube time="invalid"/>` + close, open + monday + close + `<extra/>`} {
		if _, err := ParseXML([]byte(body)); err == nil {
			t.Fatal("invalid ECB reference document was accepted")
		}
	}
}

func TestECBEnvironmentAndCachePolicy(t *testing.T) {
	var daily, historical atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Accept") != "application/xml, text/xml" {
			t.Error("the reference request omitted the published XML media types")
		}
		switch r.URL.Path {
		case "/go-daily.xml":
			daily.Add(1)
			fmt.Fprint(w, open+friday+close)
		case "/go-history.xml":
			historical.Add(1)
			fmt.Fprint(w, open+friday+monday+close)
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	t.Cleanup(server.Close)
	t.Setenv("ECB_FX_BASE_URL", server.URL)
	config := Config{DailyPath: "go-daily.xml", HistoricalPath: "go-history.xml", DisableLocalCache: true}
	newProvider := func() *Provider {
		t.Helper()
		p, err := NewFromEnv(config)
		if err != nil {
			t.Fatal(err)
		}
		return p
	}
	p := newProvider()
	ctx := t.Context()
	latest, err := p.Daily(ctx, fxrates.Options{})
	if err != nil || latest.AsOf.Format(time.DateOnly) != "2026-12-04" {
		t.Fatal("the configured mirror did not return the intended feed")
	}
	date := time.Date(2026, 12, 8, 1, 0, 0, 0, time.UTC)
	if newer, err := p.Daily(ctx, fxrates.Options{AsOf: date}); err != nil || newer.AsOf.Format(time.DateOnly) != "2026-12-07" || daily.Load() != 2 || historical.Load() != 1 {
		t.Fatal("the opt-out or a later requested date failed to fetch the historical snapshot")
	}
	now := time.Unix(1796760000, 0)
	shared, err := memory.New(memory.Config{Clock: func() time.Time { return now }})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = shared.Close() })
	config.Cache = shared
	config.BaseURL = server.URL
	t.Setenv("ECB_FX_BASE_URL", "https://go-unused.example.test")
	left, right := newProvider(), newProvider()
	for _, client := range []*Provider{left, right} {
		if _, err := client.Daily(ctx, fxrates.Options{}); err != nil {
			t.Fatal(err)
		}
	}
	if daily.Load() != 3 {
		t.Fatal("disabling local caching also disabled short-lived shared reuse")
	}
	now = now.Add(time.Second)
	if _, err := left.Daily(ctx, fxrates.Options{}); err != nil || daily.Load() != 4 {
		t.Fatal("the shared expiry did not trigger a fresh reference lookup")
	}
}

func TestECBLiveRates(t *testing.T) {
	if os.Getenv("MOLECULE_TEST_FX_VENDOR") != "1" {
		t.Skip("requires an opted-in ECB live read")
	}
	client, err := New(Config{})
	if err != nil {
		t.Fatal("could not initialize ECB rates provider")
	}
	latest, err := client.Daily(t.Context(), fxrates.Options{})
	if err != nil {
		t.Fatalf("ECB live daily reference rates failed: %v", err)
	}
	if latest.Pivot != "EUR" || len(latest.Rates) < 10 || latest.Rates["USD"] <= 0 {
		t.Fatal("ECB live daily reference rates omitted EUR cross-quotes")
	}
	date := latest.AsOf.AddDate(0, 0, -7)
	history, err := client.Daily(t.Context(), fxrates.Options{AsOf: date})
	if err != nil || history.AsOf.After(date) || history.AsOf.Before(date.AddDate(0, 0, -7)) || history.Rates["USD"] <= 0 {
		t.Fatalf("ECB live history did not resolve the prior publication: %v", err)
	}
}
