package fetch

import (
	"crypto/x509"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/core/uptime"
	"github.com/molecule-dev/molecule/go/infrastructure/bond"
)

func TestUptimeProbeWireAndBounds(t *testing.T) {
	handler := http.NewServeMux()
	handler.HandleFunc("/go-start", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodHead {
			t.Error("initial probe did not use HEAD")
		}
		http.Redirect(w, r, "/go-body", http.StatusSeeOther)
	})
	handler.HandleFunc("/go-body", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet {
			t.Error("303 redirect did not become GET")
		}
		w.Header().Set("Content-Type", "text/plain")
		w.Header().Set("X-Private", "go-fixture-private")
		_, _ = io.WriteString(w, "go-body-start")
		_, _ = io.WriteString(w, strings.Repeat("x", uptime.MaxBodyBytes))
		_, _ = io.WriteString(w, "go-after-cap")
	})
	handler.HandleFunc("/go-loop", func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, "/go-loop", http.StatusTemporaryRedirect)
	})
	server := httptest.NewTLSServer(handler)
	defer server.Close()
	roots := x509.NewCertPool()
	roots.AddCert(server.Certificate())
	p := New(Config{AllowPrivateTargets: true, Roots: roots})
	registry := new(bond.Registry)
	if _, err := uptime.Probe(t.Context(), registry, uptime.Spec{}); !errors.Is(err, uptime.ErrUnbonded) {
		t.Fatal("unconfigured uptime probe did not report the missing provider")
	}
	if err := uptime.SetProvider(registry, p); err != nil || !uptime.HasProvider(registry) || uptime.HasProvider(new(bond.Registry)) {
		t.Fatal("uptime provider was unavailable or shared by independent applications")
	}
	result, err := uptime.Probe(t.Context(), registry, uptime.Spec{URL: server.URL + "/go-start", Method: http.MethodHead})
	if err != nil || result.Status != uptime.Operational || result.Method != http.MethodGet || result.TLS == nil ||
		result.TLS.ValidTo == "" || result.BodyBytesRead == nil || *result.BodyBytesRead != uptime.MaxBodyBytes || result.Redirects == nil ||
		*result.Redirects != 1 || result.FinalURL != server.URL+"/go-body" || result.Headers["content-type"] != "text/plain" ||
		result.Headers["x-private"] != "" {
		t.Fatal("uptime result did not preserve TLS facts, redirect behavior, allowed headers and cap")
	}

	expected := "go-after-cap"
	result, err = p.Probe(t.Context(), uptime.Spec{URL: server.URL + "/go-body", ExpectText: &expected})
	if err != nil || result.Status != uptime.Down || result.ExpectTextMatched == nil || *result.ExpectTextMatched {
		t.Fatal("expected text beyond body cap was accepted")
	}
	expected = "go-body-start"
	result, err = p.Probe(t.Context(), uptime.Spec{URL: server.URL + "/go-body", ExpectText: &expected})
	if err != nil || result.Status != uptime.Operational || result.ExpectTextMatched == nil || !*result.ExpectTextMatched {
		t.Fatal("expected text within the response was not matched")
	}
	result, err = p.Probe(t.Context(), uptime.Spec{URL: server.URL + "/go-loop"})
	if err != nil || result.Status != uptime.Degraded || result.Redirects == nil || *result.Redirects != uptime.MaxRedirects ||
		result.HTTPStatus == nil || *result.HTTPStatus != http.StatusTemporaryRedirect {
		t.Fatal("redirect loop did not stop at the exact contract bound")
	}
}

type roundTripperFunc func(*http.Request) (*http.Response, error)

func (f roundTripperFunc) RoundTrip(req *http.Request) (*http.Response, error) { return f(req) }

func TestUptimeProbeRejectsPrivateRedirectAndBoundsBodyTime(t *testing.T) {
	var seen atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		seen.Add(1)
		w.WriteHeader(http.StatusOK)
		_, _ = io.WriteString(w, "go-partial-response")
		w.(http.Flusher).Flush()
		<-r.Context().Done()
	}))
	defer server.Close()
	publicOnly := New(Config{})
	underlying := publicOnly.client.Transport
	publicOnly.client.Transport = roundTripperFunc(func(r *http.Request) (*http.Response, error) {
		if r.URL.Host == "example.com" {
			return &http.Response{StatusCode: http.StatusFound, Header: http.Header{"Location": {server.URL + "/go-private"}},
				Body: io.NopCloser(strings.NewReader("")), Request: r}, nil
		}
		return underlying.RoundTrip(r)
	})
	redirected, err := publicOnly.Probe(t.Context(), uptime.Spec{URL: "https://example.com/go-redirect"})
	if err != nil || redirected.Status != uptime.Down || redirected.Redirects == nil || *redirected.Redirects != 1 ||
		!strings.Contains(redirected.Message, "public address") || seen.Load() != 0 {
		t.Fatal("private redirect was accessed or did not return a denied verdict")
	}
	timeout := 1000
	started := time.Now()
	operator := New(Config{AllowPrivateTargets: true})
	result, err := operator.Probe(t.Context(), uptime.Spec{URL: server.URL + "/go-slow-body", TimeoutMS: &timeout})
	if err != nil || result.Status != uptime.Down || !strings.Contains(result.Message, "Timed out after 1000ms") ||
		time.Since(started) > 3*time.Second || seen.Load() != 1 {
		t.Fatal("remaining probe budget did not cancel a stalled response body")
	}
}

func TestUptimePublicProbeLive(t *testing.T) {
	if os.Getenv("MOLECULE_TEST_UPTIME_PUBLIC") != "1" {
		t.Skip("enable optional public uptime probe")
	}
	text := "Example Domain"
	result, err := New(Config{}).Probe(t.Context(), uptime.Spec{URL: "https://example.com/", ExpectText: &text})
	if err != nil || result.Status == uptime.Down || result.HTTPStatus == nil || *result.HTTPStatus != 200 ||
		result.TLS == nil || result.BodyBytesRead == nil || *result.BodyBytesRead == 0 {
		t.Fatal("public HTTPS endpoint failed the live fetch probe")
	}
}
