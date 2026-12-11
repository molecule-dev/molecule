package relay

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/molecule-dev/molecule/go/bonds/http/nethttp"
	"github.com/molecule-dev/molecule/go/core/httpclient"
)

type relayRequest struct {
	URL, Method string
	Headers     map[string]string
	BodyBase64  []byte
}

func TestRelayHTTPAndVendorStatusContract(t *testing.T) {
	var calls atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost || r.URL.Path != "/api/egress-relay" ||
			r.Header.Get("Authorization") != "Basic "+base64.StdEncoding.EncodeToString([]byte("go-project:go-fixture")) {
			t.Error("relay request missing its scope or method")
		}
		var request relayRequest
		if json.NewDecoder(r.Body).Decode(&request) != nil || request.URL != "https://go-vendor.example.test/api?q=go-search" ||
			request.Method != http.MethodPost || !bytes.Equal(request.BodyBase64, []byte{0, 1, 255}) ||
			request.Headers["authorization"] != "Bearer go-vendor-fixture" || request.Headers["x-go-private"] != "" {
			t.Error("vendor request did not preserve method, URL, scoped headers, and bytes")
		}
		calls.Add(1)
		w.Header().Set("X-Relay-Status", "422")
		w.Header().Set("X-Go-Vendor", "go-vendor-response")
		w.Header().Set("Access-Control-Allow-Origin", "*")
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"kind":"go-validation"}`))
	}))
	defer server.Close()
	wire, err := New(Config{URL: server.URL + "/api/egress-relay", Credential: "go-project:go-fixture"})
	if err != nil {
		t.Fatal(err)
	}
	client, err := wire.Client(nethttp.Config{})
	if err != nil {
		t.Fatal(err)
	}
	received, err := client.Do(t.Context(), httpclient.Request{
		Method: http.MethodPost, URL: "https://go-vendor.example.test/api?q=go-search",
		Header: http.Header{
			"Authorization": {"Bearer go-vendor-fixture"}, "Connection": {"X-Go-Private"}, "X-Go-Private": {"go-private-fixture"},
		},
		Body: []byte{0, 1, 255},
	})
	var upstream *httpclient.Error
	if !errors.As(err, &upstream) || upstream.Code != "UPSTREAM_STATUS" || upstream.Status != 422 ||
		received.Status != 422 || string(received.Body) != `{"kind":"go-validation"}` ||
		received.Header.Get("X-Go-Vendor") != "go-vendor-response" || received.Header.Get("X-Relay-Status") != "" ||
		received.Header.Get("Access-Control-Allow-Origin") != "" || calls.Load() != 1 {
		t.Fatalf("relay did not preserve upstream response semantics: %v", err)
	}
}

func TestRelayRedirectKeepsScopeAcrossMultipleHops(t *testing.T) {
	var calls atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var request relayRequest
		if json.NewDecoder(r.Body).Decode(&request) != nil {
			t.Error("invalid relay body")
		}
		step := calls.Add(1)
		switch step {
		case 1:
			if request.Headers["authorization"] != "Bearer go-vendor-fixture" || request.Method != http.MethodPost {
				t.Error("first upstream hop lost its app credential or method")
			}
			w.Header().Set("X-Relay-Status", "303")
			w.Header().Set("Location", "https://sub.go-vendor.example.test/go-next")
		case 2:
			if request.Headers["authorization"] != "" || request.Headers["cookie"] != "" ||
				request.Headers["content-type"] != "" || request.Headers["x-go-secret"] != "" ||
				request.Method != http.MethodGet || len(request.BodyBase64) != 0 {
				t.Error("cross-origin request retained prior credentials, method, or body")
			}
			w.Header().Set("X-Relay-Status", "307")
			w.Header().Set("Location", "https://go-vendor.example.test/go-return")
		case 3:
			if request.Headers["authorization"] != "" || request.Headers["cookie"] != "" || request.Method != http.MethodGet {
				t.Error("prior origin credentials reappeared on a later redirect")
			}
			w.Header().Set("X-Relay-Status", "204")
		default:
			t.Error("unexpected extra redirect")
			w.Header().Set("X-Relay-Status", "500")
		}
	}))
	defer server.Close()
	wire, err := New(Config{URL: server.URL, Credential: "go-project:go-fixture", MaxRedirects: 2})
	if err != nil {
		t.Fatal(err)
	}
	request, err := http.NewRequestWithContext(t.Context(), http.MethodPost, "https://go-vendor.example.test/go-first", strings.NewReader("go-payload"))
	if err != nil {
		t.Fatal(err)
	}
	request.Header.Set("Authorization", "Bearer go-vendor-fixture")
	request.Header.Set("Cookie", "go-session=go-private-fixture")
	request.Header.Set("Content-Type", "text/plain")
	request.Header.Set("X-Go-Secret", "go-vendor-private-header")
	final, err := wire.HTTPClient().Do(request)
	if err != nil {
		t.Fatal(err)
	}
	defer final.Body.Close()
	body, err := io.ReadAll(final.Body)
	if err != nil || len(body) != 0 || final.StatusCode != 204 || calls.Load() != 3 {
		t.Fatalf("redirect did not terminate on upstream 204: %v", err)
	}
}

func TestRelayRedirectPolicyAndScopedBootstrap(t *testing.T) {
	const credential = "go-relay-project:go-relay-fixture"
	var requests atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		requests.Add(1)
		if r.Header.Get("Authorization") != "Basic "+base64.StdEncoding.EncodeToString([]byte(credential)) {
			t.Error("the configured relay did not get its fixture credential")
		}
		var request relayRequest
		if err := json.NewDecoder(r.Body).Decode(&request); err != nil || request.Method != http.MethodPost ||
			request.URL != "https://go-source.example.test/go-redirect" || string(request.BodyBase64) != "go-fixture-private-body" {
			t.Error("relay changed the initial wire request")
		}
		w.Header().Set("X-Relay-Status", "307")
		w.Header().Set("Location", "https://go-target.example.test/go-next")
	}))
	defer server.Close()
	t.Setenv("MOLECULE_EGRESS_RELAY_URL", server.URL)
	t.Setenv("MOLECULE_EGRESS_CREDENTIAL", credential)
	if _, err := New(Config{URL: server.URL + "/go-another-relay"}); err == nil {
		t.Fatal("a different relay URL reused the environment credential")
	}
	for _, sample := range []struct {
		name   string
		policy RedirectPolicy
	}{
		{"manual", ManualRedirects}, {"reject", RejectRedirects}, {"follow without replay", FollowRedirects},
	} {
		t.Run(sample.name, func(t *testing.T) {
			transport, err := New(Config{RedirectPolicy: sample.policy})
			if err != nil {
				t.Fatal("the environment-selected relay did not start")
			}
			if strings.Contains(fmt.Sprintf("%+v %#v", Config{Credential: credential}, transport), credential) {
				t.Fatal("relay diagnostics exposed a credential")
			}
			request, err := http.NewRequestWithContext(t.Context(), http.MethodPost,
				"https://go-source.example.test/go-redirect", strings.NewReader("go-fixture-private-body"))
			if err != nil {
				t.Fatal(err)
			}
			response, err := transport.HTTPClient().Do(request)
			if sample.policy == ManualRedirects {
				if err != nil || response.StatusCode != http.StatusTemporaryRedirect {
					t.Fatal("manual redirects did not preserve the redirect response")
				}
				_ = response.Body.Close()
				return
			}
			var failure *Error
			if !errors.As(err, &failure) || failure.Kind != Redirect {
				t.Fatal("redirect refusal did not report its typed failure")
			}
		})
	}
	if requests.Load() != 3 {
		t.Fatal("relay replayed a request or used an untrusted configured endpoint")
	}
}

func TestRelayRefusalProtocolAndCredentialBoundaries(t *testing.T) {
	var calls atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch calls.Add(1) {
		case 1:
			w.Header().Set("X-Relay-Error", "1")
			w.WriteHeader(http.StatusForbidden)
			_, _ = w.Write([]byte(`{"error":"go-private-fixture"}`))
		case 2:
			w.WriteHeader(http.StatusBadGateway)
		default:
			w.Header().Set("X-Relay-Status", "go-illegal-status")
			w.WriteHeader(http.StatusOK)
		}
	}))
	defer server.Close()
	wire, err := New(Config{URL: server.URL, Credential: "Basic " + base64.StdEncoding.EncodeToString([]byte("go-scope:go-fixture"))})
	if err != nil {
		t.Fatal(err)
	}
	for _, expected := range []struct {
		kind   Kind
		status int
	}{{Refused, 403}, {Unavailable, 502}, {Protocol, 200}} {
		request, err := http.NewRequestWithContext(t.Context(), http.MethodGet, "https://go-vendor.example.test/go-refusal", nil)
		if err != nil {
			t.Fatal(err)
		}
		_, err = wire.HTTPClient().Do(request)
		var relayErr *Error
		if !errors.As(err, &relayErr) || relayErr.Status != expected.status || relayErr.Kind != expected.kind ||
			strings.Contains(err.Error(), "go-private-fixture") {
			t.Fatalf("relay failure differs from its safe typed status: %v", err)
		}
	}
	if _, err := New(Config{URL: "http://go-public.example.test", Credential: "go-project:go-fixture"}); err == nil {
		t.Fatal("relay allowed its credential over public cleartext")
	}
}
