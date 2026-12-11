package browsercapture

import (
	"bufio"
	"context"
	"errors"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/chromedp/chromedp"
)

func makeDummyBrowserBinary(t *testing.T) string {
	t.Helper()
	bin := filepath.Join(t.TempDir(), "fake-chromium")
	if err := os.WriteFile(bin, []byte("#!/bin/sh\nexit 1\n"), 0700); err != nil {
		t.Fatal(err)
	}
	return bin
}

func TestBrowserCaptureConfigAndEgressContract(t *testing.T) {
	bin := makeDummyBrowserBinary(t)

	// Invalid timeouts, concurrency, or missing executable fail New.
	for _, cfg := range []Config{
		{Executable: bin, Timeout: -time.Second},
		{Executable: bin, MaxConcurrent: -1},
		{Executable: bin, MaxConcurrent: 33},
		{Executable: filepath.Join(t.TempDir(), "missing-chromium")},
	} {
		if _, err := New(cfg); err == nil {
			t.Fatalf("expected New(%+v) to fail", cfg)
		}
	}

	// MOLECULE_CHROMIUM_EXECUTABLE env fallback works when Executable is empty.
	t.Setenv("MOLECULE_CHROMIUM_EXECUTABLE", bin)
	browser, err := New(Config{})
	if err != nil {
		t.Fatalf("New with MOLECULE_CHROMIUM_EXECUTABLE failed: %v", err)
	}
	if browser.config.Executable != bin || browser.config.Timeout != 30*time.Second || browser.config.MaxConcurrent != 2 || browser.cache == nil {
		t.Fatalf("unexpected defaults: %+v", browser.config)
	}

	noop := func(context.Context, *chromedp.Target) (string, error) { return "", nil }
	publicURL, _ := url.Parse("https://example.com/")
	// Invalid Run inputs fail with ErrRender before launching a browser.
	for _, job := range []Job{
		{Width: 0, Height: 100, Scale: 1, HTML: "<p>hi</p>"},
		{Width: 100, Height: 0, Scale: 1, HTML: "<p>hi</p>"},
		{Width: 100, Height: 100, Scale: 0.5, HTML: "<p>hi</p>"},
		{Width: 100, Height: 100, Scale: 1, Delay: -time.Millisecond, HTML: "<p>hi</p>"},
		{Width: 100, Height: 100, Scale: 1},
		{Width: 100, Height: 100, Scale: 1, URL: publicURL, HTML: "<p>both</p>"},
	} {
		if _, err := Run(t.Context(), browser, job, noop); !errors.Is(err, ErrRender) {
			t.Fatalf("invalid job %+v returned %v, want ErrRender", job, err)
		}
	}
	if _, err := Run(t.Context(), nil, Job{Width: 100, Height: 100, Scale: 1, HTML: "<p>x</p>"}, noop); !errors.Is(err, ErrRender) {
		t.Fatalf("nil browser returned %v", err)
	}
	if _, err := Run[string](t.Context(), browser, Job{Width: 100, Height: 100, Scale: 1, HTML: "<p>x</p>"}, nil); !errors.Is(err, ErrRender) {
		t.Fatalf("nil action returned %v", err)
	}

	// Private, loopback, link-local, and local hosts are refused with ErrPrivateTarget BEFORE launching Chromium.
	for _, raw := range []string{
		"http://127.0.0.1/secret",
		"http://localhost/secret",
		"http://sub.localhost/secret",
		"http://printer.local/secret",
		"http://169.254.169.254/latest/meta-data/",
		"http://10.0.0.1/internal",
		"http://[::1]/secret",
	} {
		target, err := url.Parse(raw)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := Run(t.Context(), browser, Job{URL: target, Width: 100, Height: 100, Scale: 1}, noop); !errors.Is(err, ErrPrivateTarget) {
			t.Fatalf("private URL %q returned %v, want ErrPrivateTarget", raw, err)
		}
	}

	// Close is idempotent and prevents subsequent captures.
	if err := browser.Close(); err != nil {
		t.Fatal(err)
	}
	if err := browser.Close(); err != nil {
		t.Fatal(err)
	}
	if _, err := Run(t.Context(), browser, Job{HTML: "<p>closed</p>", Width: 100, Height: 100, Scale: 1}, noop); !errors.Is(err, ErrRender) {
		t.Fatalf("closed browser Run returned %v, want ErrRender", err)
	}
}

func TestBrowserCaptureProxyEgressStubServer(t *testing.T) {
	var upstreamHits atomic.Int32
	var seenProxyAuth atomic.Bool
	var seenCustomHop atomic.Bool
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		upstreamHits.Add(1)
		if r.Header.Get("Proxy-Authorization") != "" {
			seenProxyAuth.Store(true)
		}
		if r.Header.Get("X-Hop-Secret") != "" {
			seenCustomHop.Store(true)
		}
		w.Header().Set("X-Upstream", "ok")
		_, _ = io.WriteString(w, "stub-payload")
	}))
	defer upstream.Close()

	// 1. Default proxy (allowPrivate=false) blocks loopback HTTP AND CONNECT tunnels.
	guarded, err := startProxy(t.Context(), false)
	if err != nil {
		t.Fatal(err)
	}
	defer guarded.close()

	proxyURL, err := url.Parse("http://" + guarded.address)
	if err != nil {
		t.Fatal(err)
	}
	guardedClient := &http.Client{
		Transport: &http.Transport{Proxy: http.ProxyURL(proxyURL)},
		Timeout:   3 * time.Second,
	}
	resp, err := guardedClient.Get(upstream.URL + "/blocked")
	if err != nil {
		t.Fatal(err)
	}
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusBadGateway || upstreamHits.Load() != 0 {
		t.Fatalf("guarded HTTP proxy returned %d (hits=%d), want 502 with 0 hits", resp.StatusCode, upstreamHits.Load())
	}

	// CONNECT to loopback is also blocked with 502.
	upstreamAddr := strings.TrimPrefix(upstream.URL, "http://")
	conn, err := net.DialTimeout("tcp", guarded.address, 2*time.Second)
	if err != nil {
		t.Fatal(err)
	}
	_, _ = io.WriteString(conn, "CONNECT "+upstreamAddr+" HTTP/1.1\r\nHost: "+upstreamAddr+"\r\n\r\n")
	connectResp, err := http.ReadResponse(bufio.NewReader(conn), &http.Request{Method: http.MethodConnect})
	_ = conn.Close()
	if err != nil || connectResp.StatusCode != http.StatusBadGateway {
		t.Fatalf("guarded CONNECT returned %v / %+v, want 502", err, connectResp)
	}

	// Invalid CONNECT host (missing port) returns 403.
	conn2, err := net.DialTimeout("tcp", guarded.address, 2*time.Second)
	if err != nil {
		t.Fatal(err)
	}
	_, _ = io.WriteString(conn2, "CONNECT badhost HTTP/1.1\r\nHost: badhost\r\n\r\n")
	badConnResp, err := http.ReadResponse(bufio.NewReader(conn2), &http.Request{Method: http.MethodConnect})
	_ = conn2.Close()
	if err != nil || badConnResp.StatusCode != http.StatusForbidden {
		t.Fatalf("invalid CONNECT returned %v / %+v, want 403", err, badConnResp)
	}

	// 2. Permissive proxy (allowPrivate=true) forwards HTTP and strips hop-by-hop headers, and refuses userinfo URLs.
	permissive, err := startProxy(t.Context(), true)
	if err != nil {
		t.Fatal(err)
	}
	defer permissive.close()

	permProxyURL, _ := url.Parse("http://" + permissive.address)
	permClient := &http.Client{
		Transport: &http.Transport{Proxy: http.ProxyURL(permProxyURL)},
		Timeout:   3 * time.Second,
	}
	req, err := http.NewRequestWithContext(t.Context(), http.MethodGet, upstream.URL+"/ok", nil)
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Proxy-Authorization", "Basic dGVzdDp0ZXN0")
	req.Header.Set("Connection", "X-Hop-Secret")
	req.Header.Set("X-Hop-Secret", "drop-me")
	okResp, err := permClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	body, _ := io.ReadAll(okResp.Body)
	_ = okResp.Body.Close()
	if okResp.StatusCode != http.StatusOK || string(body) != "stub-payload" || okResp.Header.Get("X-Upstream") != "ok" {
		t.Fatalf("permissive proxy response = %d %q", okResp.StatusCode, string(body))
	}
	if seenProxyAuth.Load() || seenCustomHop.Load() {
		t.Fatal("proxy did not strip hop-by-hop headers")
	}

	// CONNECT tunnel works when allowPrivate=true.
	tunnel, err := net.DialTimeout("tcp", permissive.address, 2*time.Second)
	if err != nil {
		t.Fatal(err)
	}
	defer tunnel.Close()
	_, _ = io.WriteString(tunnel, "CONNECT "+upstreamAddr+" HTTP/1.1\r\nHost: "+upstreamAddr+"\r\n\r\n")
	reader := bufio.NewReader(tunnel)
	tunResp, err := http.ReadResponse(reader, &http.Request{Method: http.MethodConnect})
	if err != nil || tunResp.StatusCode != http.StatusOK {
		t.Fatalf("permissive CONNECT returned %v / %+v", err, tunResp)
	}
	_, _ = io.WriteString(tunnel, "GET /tunneled HTTP/1.1\r\nHost: "+upstreamAddr+"\r\nConnection: close\r\n\r\n")
	tunHTTP, err := http.ReadResponse(reader, &http.Request{Method: http.MethodGet})
	if err != nil || tunHTTP.StatusCode != http.StatusOK {
		t.Fatalf("tunneled HTTP request returned %v / %+v", err, tunHTTP)
	}
	tunBody, _ := io.ReadAll(tunHTTP.Body)
	_ = tunHTTP.Body.Close()
	if string(tunBody) != "stub-payload" {
		t.Fatalf("tunneled body = %q, want stub-payload", string(tunBody))
	}
}
