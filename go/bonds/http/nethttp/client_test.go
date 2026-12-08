package nethttp_test

import (
	"context"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/http/axios"
	"github.com/molecule-dev/molecule/go/bonds/http/fetch"
	"github.com/molecule-dev/molecule/go/bonds/http/nethttp"
	"github.com/molecule-dev/molecule/go/core/httpclient"
)

func TestHTTPContract(t *testing.T) {
	var followed atomic.Bool
	redirectTarget := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		followed.Store(true)
		w.WriteHeader(200)
	}))
	defer redirectTarget.Close()
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/echo":
			var expected = `{"ok":true}`
			body, err := io.ReadAll(r.Body)
			if err != nil || string(body) != expected || r.Header.Get("Content-Type") != "application/json" || r.URL.Query().Get("limit") != "2" {
				t.Error("request encoding differed from the contract")
			}
			_, _ = io.WriteString(w, expected)
		case "/redirect":
			http.Redirect(w, r, redirectTarget.URL, http.StatusFound)
		case "/oversize":
			_, _ = io.WriteString(w, strings.Repeat("x", 130))
		case "/fail":
			http.Error(w, "service error", http.StatusTooManyRequests)
		default:
			<-r.Context().Done()
		}
	}))
	defer upstream.Close()
	client, err := nethttp.New(nethttp.Config{BaseURL: upstream.URL, MaxResponseBytes: 128})
	if err != nil {
		t.Fatal(err)
	}
	body, resp, err := httpclient.JSON[map[string]bool](t.Context(), client, httpclient.Request{
		URL: "/echo?limit=1", Method: "POST", Body: map[string]bool{"ok": true}, Query: map[string][]string{"limit": {"2"}},
	})
	if err != nil || resp.Status != 200 || !body["ok"] {
		t.Fatal("valid JSON response was not decoded")
	}
	resp, err = client.Do(t.Context(), httpclient.Request{URL: "/redirect"})
	if resp.Status != 302 || err == nil || followed.Load() {
		t.Fatal("cross-origin redirect was followed")
	}
	resp, err = client.Do(t.Context(), httpclient.Request{URL: "/oversize"})
	if len(resp.Body) != 0 || err == nil {
		t.Fatal("oversized response was returned")
	}
	resp, err = client.Do(t.Context(), httpclient.Request{URL: "/fail?token=go-fixture-credential"})
	if resp.Status != 429 || err == nil || strings.Contains(err.Error(), "go-fixture-credential") {
		t.Fatal("HTTP status or credential redaction was lost")
	}
	_, err = client.Do(t.Context(), httpclient.Request{URL: "/timeout", Timeout: 20 * time.Millisecond})
	if !errors.Is(err, context.DeadlineExceeded) {
		t.Fatal("request timeout was not classified")
	}
	canceled, cancel := context.WithCancel(t.Context())
	cancel()
	_, err = client.Do(canceled, httpclient.Request{URL: "/echo"})
	if !errors.Is(err, context.Canceled) {
		t.Fatal("request cancellation was not classified")
	}
}

func TestHTTPCompatibilityProvidersOnMailpit(t *testing.T) {
	base := os.Getenv("MOLECULE_TEST_MAILPIT_URL")
	if base == "" {
		t.Skip("supply the local Mailpit URL for live HTTP verification")
	}
	check := func(t *testing.T, client httpclient.Client) httpclient.Response {
		t.Helper()
		response, err := client.Do(t.Context(), httpclient.Request{URL: "/"})
		if err != nil || response.Status != http.StatusOK || !strings.Contains(string(response.Body), "Mailpit") {
			t.Fatal("HTTP provider did not return the live service page")
		}
		return response
	}
	t.Run("fetch", func(t *testing.T) {
		client, err := fetch.New(fetch.Config{BaseURL: base})
		if err != nil {
			t.Fatal("Fetch did not accept the local endpoint")
		}
		check(t, client)
	})
	t.Run("axios", func(t *testing.T) {
		client, err := axios.New(axios.Config{NativeConfig: httpclient.NativeConfig{BaseURL: base}})
		if err != nil {
			t.Fatal("Axios did not accept the local endpoint")
		}
		client.AddResponseInterceptor(func(_ context.Context, response httpclient.Response) (httpclient.Response, error) {
			response.Header.Set("X-Molecule-Checked", "go-live")
			return response, nil
		})
		if response := check(t, client); response.Header.Get("X-Molecule-Checked") != "go-live" {
			t.Fatal("Axios did not transform the live response")
		}
	})
}
