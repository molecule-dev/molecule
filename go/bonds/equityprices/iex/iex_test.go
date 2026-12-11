package iex_test

import (
	"context"
	"crypto/rand"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/equityprices/iex"
	"github.com/molecule-dev/molecule/go/core/equityprices"
	"github.com/molecule-dev/molecule/go/core/httpclient"
	"github.com/molecule-dev/molecule/go/core/secrets"
)

func TestIEXRetiredProtocol(t *testing.T) {
	t.Setenv("IEX_API_KEY", "")
	const token = "go-protocol-fixture"
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Query().Get("token") != token {
			t.Error("request omitted the configured credential binding")
			http.Error(w, "unauthorized", 401)
			return
		}
		var payload string
		switch r.URL.EscapedPath() {
		case "/stable/stock/GO/quote":
			payload = `{"latestPrice":5.14,"currency":"CAD","latestUpdate":1750000000000,"primaryExchange":"NASDAQ"}`
		case "/stable/stock/GO/chart/1d":
			payload = `[{"date":"2026-03-01","minute":"20:15","close":5.14},{"date":"2026-03-01","minute":"18:00","close":4.05},{"date":"invalid","close":1},{"date":"2026-03-02"}]`
		case "/stable/stock/GO/company":
			payload = `{"symbol":"GO"}`
		case "/stable/stock/GO/stats":
			payload = `{"marketcap":100,"peRatio":10,"ttmEPS":1.5,"dividendYield":2.5}`
		case "/stable/search/Go%20Corp%2FA":
			payload = `[{"symbol":"GO","securityName":"Go Corp","exchange":"NASDAQ","currency":"CAD"},{"symbol":"BAD"}]`
		case "/stable/stock/QUOTA/quote":
			w.WriteHeader(http.StatusPaymentRequired)
			payload = `{"error":"quota"}`
		case "/stable/stock/FAILED/quote":
			w.WriteHeader(http.StatusBadGateway)
			payload = `{"error":"go-protocol-fixture"}`
		default:
			t.Error("unexpected IEX request path")
			w.WriteHeader(404)
		}
		_, _ = io.WriteString(w, payload)
	}))
	defer upstream.Close()
	p, err := iex.New(iex.Config{BaseURL: upstream.URL + "/stable", APIKey: token})
	if err != nil {
		t.Fatal(err)
	}
	ctx := t.Context()
	quote, err := p.Quote(ctx, "GO")
	if err != nil || quote.Symbol != "GO" || quote.Price != 5.14 || quote.Currency != "CAD" || quote.Exchange != "NASDAQ" ||
		!quote.Time.Equal(time.UnixMilli(1750000000000)) {
		t.Fatal("IEX quote normalization differs from contract")
	}
	bars, err := p.Historical(ctx, "GO", equityprices.Day)
	if err != nil || len(bars) != 2 || bars[0].Close != 4.05 || !bars[0].Time.Before(bars[1].Time) {
		t.Fatal("IEX chart mapping lost order or invalid-bar filtering")
	}
	stats, err := p.Fundamentals(ctx, "GO")
	if err != nil || stats.Symbol != "GO" || stats.DividendYield == nil || *stats.DividendYield != 0.025 || stats.MarketCap == nil || *stats.MarketCap != 100 {
		t.Fatal("IEX fundamentals normalization differs from contract")
	}
	matches, err := p.Search(ctx, "Go Corp/A")
	if err != nil || len(matches) != 1 || matches[0].Name != "Go Corp" || matches[0].Exchange != "NASDAQ" {
		t.Fatal("IEX search shape or URL escaping failed")
	}
	if exchanges, err := p.Exchanges(ctx); err != nil || len(exchanges) != 7 {
		t.Fatal("exchange coverage catalogue unavailable")
	}
	if _, err = p.Quote(ctx, "QUOTA"); !errors.Is(err, equityprices.ErrRateLimited) {
		t.Fatal("quota response was not classified")
	}
	if _, err = p.Quote(ctx, "FAILED"); !errors.Is(err, equityprices.ErrUpstream) || strings.Contains(err.Error(), token) {
		t.Fatal("upstream failure lost classification or disclosed request data")
	}
	if _, err = p.Historical(ctx, "GO", "unsupported"); !errors.Is(err, equityprices.ErrUnsupportedRange) {
		t.Fatal("unsupported range was sent to vendor")
	}
	noKey, err := iex.New(iex.Config{BaseURL: upstream.URL})
	if err != nil {
		t.Fatal(err)
	}
	if _, err = noKey.Quote(context.Background(), "GO"); !errors.Is(err, equityprices.ErrMissingKey) {
		t.Fatal("missing credential was not detected before issuing a request")
	}
}

func TestIEXRetiredDefaultsAndValueFreeConfiguration(t *testing.T) {
	fixture := rand.Text()
	t.Setenv("IEX_API_KEY", fixture)
	t.Setenv("IEX_BASE_URL", "")
	transport := new(countingClient)
	for _, endpoint := range []string{"", "https://sandbox.iexapis.com/stable"} {
		config := iex.Config{BaseURL: endpoint, APIKey: fixture, Client: transport}
		provider, err := iex.New(config)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := provider.Quote(t.Context(), "GO"); !errors.Is(err, iex.ErrRetiredEndpoint) || transport.calls.Load() != 0 {
			t.Fatal("retired IEX endpoint contacted the transport")
		}
		if display := fmt.Sprintf("%v %+v %#v %v %+v %#v", config, config, config, provider, provider, provider); strings.Contains(display, fixture) {
			t.Fatal("retired IEX configuration included its credential in diagnostic output")
		}
	}
	redacted := iex.SanitizeURL("https://go-test.example/quote?TOKEN=" + fixture + "&filter=go-us&%74oken=" + fixture)
	if strings.Contains(redacted, fixture) || strings.Count(redacted, "REDACTED") != 2 || !strings.Contains(redacted, "filter=go-us") {
		t.Fatal("the URL helper did not redact all token values while preserving ordinary parameters")
	}
	service := secrets.New(nil)
	if err := service.Register(iex.SecretDefinitions()...); err != nil {
		t.Fatal(err)
	}
	if report, err := service.Report(t.Context(), []string{"IEX_API_KEY"}); err != nil || !report.OK || len(report.Entries) != 1 || !report.Entries[0].Required {
		t.Fatal("the compatible endpoint's credential was not reported as required")
	}
	t.Setenv("IEX_BASE_URL", "https://go-legacy.example/stable")
	p, err := iex.New(iex.Config{Client: transport, Timeout: 3 * time.Second})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := p.Quote(t.Context(), "GO"); err != nil || transport.calls.Load() != 1 || transport.last.Timeout != 3*time.Second || transport.last.Query.Get("token") != fixture {
		t.Fatal("the selected compatible endpoint did not carry its configured token and timeout")
	}
	unspecified, err := iex.New(iex.Config{BaseURL: "https://go-unrelated.example/stable", Client: transport})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := unspecified.Quote(t.Context(), "GO"); !errors.Is(err, equityprices.ErrMissingKey) || transport.calls.Load() != 1 {
		t.Fatal("a separately selected endpoint inherited the configured endpoint's credentials")
	}
}

type countingClient struct {
	calls atomic.Int32
	last  httpclient.Request
}

func (c *countingClient) Do(_ context.Context, request httpclient.Request) (httpclient.Response, error) {
	c.last = request
	c.calls.Add(1)
	return httpclient.Response{Status: http.StatusOK, Body: []byte(`{"symbol":"GO","latestPrice":9}`)}, nil
}
