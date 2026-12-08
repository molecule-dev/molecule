package linkpreview

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/internal/webfetch"
)

type memoryCache struct {
	value Preview
	ttl   time.Duration
}

func (c *memoryCache) Get(_ context.Context, _ string) (Preview, bool, error) {
	return c.value, c.value.URL != "", nil
}

func (c *memoryCache) Set(_ context.Context, _ string, value Preview, ttl time.Duration) error {
	c.value, c.ttl = value, ttl
	return nil
}

func TestLinkPreviewParsesMetadataAfterRedirectAndHonorsCache(t *testing.T) {
	var requests atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		requests.Add(1)
		if r.Header.Get("User-Agent") != "go-fixture-reader" {
			t.Error("custom user agent was not sent")
		}
		if !strings.HasPrefix(r.Header.Get("Accept"), "text/html,application/xhtml+xml") ||
			!strings.HasPrefix(r.Header.Get("Accept-Language"), "en") {
			t.Error("the default preview accept headers were missing")
		}
		if r.URL.Path == "/" {
			http.Redirect(w, r, "/go-article/index.html", http.StatusFound)
			return
		}
		w.Header().Set("Content-Type", "text/html; charset=UTF-8")
		_, _ = w.Write([]byte(`<head><title>regular title</title><meta name="twitter:title" content="Twitter title">
			<meta content="Go &amp; html" property="og:title"><meta property="og:title" content="ignored">
			<meta name="twitter:description" content="Go description"><link rel="alternate" href="../discover" type="application/json+oembed">
			<meta content="./cover.png" property="og:image:url"></head><body>` + strings.Repeat("x", 4096)))
	}))
	defer server.Close()
	cache := &memoryCache{}
	client, err := New(Config{UserAgent: "go-fixture-reader", MaxBodyBytes: 1200, Cache: cache, CacheTTL: 2 * time.Minute, AllowPrivateNetworks: true})
	if err != nil {
		t.Fatal(err)
	}
	out, err := client.Preview(t.Context(), server.URL)
	if err != nil || out.URL != server.URL+"/go-article/index.html" || out.Image != server.URL+"/go-article/cover.png" ||
		out.OEmbedURL != server.URL+"/discover" || out.Title != "Go & html" || out.Description != "Go description" || out.Type != "website" {
		t.Fatal("preview lost metadata priorities, redirect URL, relative links or decoding")
	}
	cached, err := client.Preview(t.Context(), server.URL)
	if err != nil || cached != out || requests.Load() != 2 || cache.ttl != 2*time.Minute {
		t.Fatal("the input key was not cached for the configured interval")
	}
	raw, err := client.FetchHTML(t.Context(), server.URL+"/go-article/index.html")
	if err != nil || !raw.Truncated || len(raw.Body) != 1200 || raw.Status != 200 || requests.Load() != 3 {
		t.Fatal("the raw HTML helper did not expose bounded content and response metadata")
	}
}

type privateResolver struct{ calls atomic.Int32 }

func (r *privateResolver) LookupNetIP(context.Context, string, string) ([]netip.Addr, error) {
	r.calls.Add(1)
	return []netip.Addr{netip.MustParseAddr("127.0.0.1")}, nil
}

func TestLinkPreviewPinsCustomDNSAndResolvesLinks(t *testing.T) {
	resolver := &privateResolver{}
	client, err := New(Config{Resolver: resolver})
	if err != nil {
		t.Fatal(err)
	}
	const address = "https://go-preview.example.test/article/index.html"
	_, err = client.FetchHTML(t.Context(), address)
	var failure *Failure
	if !errors.As(err, &failure) || failure.Code != webfetch.Private || resolver.calls.Load() != 1 {
		t.Fatal("resolver injection allowed a restricted address or bypassed the network policy")
	}
	if !PrivateHost("localhost.") || !PrivateHost("[::1]") || !PrivateAddress(netip.MustParseAddr("::1")) ||
		PrivateHost("go-preview.example.test") || CheckPublicHost(t.Context(), "go-preview.example.test", resolver) == nil ||
		resolver.calls.Load() != 2 {
		t.Fatal("host classification did not enforce the same policy as the fetcher")
	}
	if url, err := ValidateURL(address, false); err != nil || url.Hostname() != "go-preview.example.test" ||
		ResolveURL("../go-photo.png", address) != "https://go-preview.example.test/go-photo.png" ||
		ResolveURL("file:///go-fixture", address) != "" {
		t.Fatal("public URL helpers did not preserve the syntax or relative-link contract")
	}
}

func TestLinkPreviewBoundsRedirectsAndContentTypes(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/go-redirect" {
			http.Redirect(w, r, "/", http.StatusFound)
			return
		}
		w.Header().Set("Content-Type", "application/pdf")
		_, _ = w.Write([]byte("go-fixture-content"))
	}))
	defer server.Close()
	zero := 0
	client, err := New(Config{AllowPrivateNetworks: true, MaxRedirects: &zero})
	if err != nil {
		t.Fatal(err)
	}
	_, err = client.Preview(t.Context(), server.URL+"/go-redirect")
	var failure *Failure
	if !errors.As(err, &failure) || failure.Code != webfetch.Redirects {
		t.Fatal("explicit redirect bound was ignored")
	}
	_, err = client.Preview(t.Context(), server.URL)
	if !errors.As(err, &failure) || failure.Code != webfetch.ContentType {
		t.Fatal("non-HTML content type was accepted")
	}
	public, err := New(Config{})
	if err != nil {
		t.Fatal(err)
	}
	_, err = public.Preview(t.Context(), server.URL)
	if !errors.As(err, &failure) || failure.Code != webfetch.Private {
		t.Fatal("default network policy did not block the private fixture")
	}
	_, err = public.Preview(t.Context(), "invalid URL")
	if !errors.As(err, &failure) || failure.Code != webfetch.InvalidURL {
		t.Fatal("invalid URLs did not return the contract code")
	}
}
