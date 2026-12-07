package ecb

import (
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"slices"
	"sync/atomic"
	"testing"
	"time"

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
