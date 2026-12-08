// Package linkpreview retrieves Open Graph and Twitter Card metadata.
package linkpreview

import (
	"context"
	"net/netip"
	"net/url"
	"time"

	"github.com/molecule-dev/molecule/go/internal/publicnet"
	"github.com/molecule-dev/molecule/go/internal/webfetch"
)

const DefaultUserAgent = "Mozilla/5.0 (compatible; LinkPreviewBot/1.0)"

type Failure = webfetch.Failure
type Resolver = publicnet.Resolver
type FetchedHTML = webfetch.Response

type Preview struct {
	Title       string `json:"title,omitempty"`
	Description string `json:"description,omitempty"`
	Image       string `json:"image,omitempty"`
	SiteName    string `json:"siteName,omitempty"`
	URL         string `json:"url"`
	Type        string `json:"type,omitempty"`
	OEmbedURL   string `json:"oembedUrl,omitempty"`
}

type Cache interface {
	Get(context.Context, string) (Preview, bool, error)
	Set(context.Context, string, Preview, time.Duration) error
}

type Config struct {
	Timeout, CacheTTL    time.Duration
	MaxBodyBytes         int64
	MaxRedirects         *int
	UserAgent            string
	AllowPrivateNetworks bool
	AcceptedContentTypes []string
	Resolver             Resolver
	Cache                Cache
}

type Client struct {
	wire     *webfetch.Client
	cache    Cache
	cacheTTL time.Duration
	accept   []string
}

func New(cfg Config) (*Client, error) {
	if cfg.UserAgent == "" {
		cfg.UserAgent = DefaultUserAgent
	}
	if cfg.CacheTTL == 0 {
		cfg.CacheTTL = 10 * time.Minute
	}
	if cfg.CacheTTL < 0 {
		return nil, &webfetch.Failure{Code: webfetch.Fetch}
	}
	if len(cfg.AcceptedContentTypes) == 0 {
		cfg.AcceptedContentTypes = []string{"text/html", "application/xhtml+xml"}
	}
	wire, err := webfetch.New(webfetch.Config{Timeout: cfg.Timeout, MaxBodyBytes: cfg.MaxBodyBytes, MaxRedirects: cfg.MaxRedirects,
		UserAgent: cfg.UserAgent, AllowPrivate: cfg.AllowPrivateNetworks, Resolver: cfg.Resolver})
	if err != nil {
		return nil, err
	}
	return &Client{wire: wire, cache: cfg.Cache, cacheTTL: cfg.CacheTTL, accept: append([]string(nil), cfg.AcceptedContentTypes...)}, nil
}

func (c *Client) Preview(ctx context.Context, raw string) (Preview, error) {
	if err := c.wire.Validate(raw); err != nil {
		return Preview{}, err
	}
	if c.cache != nil {
		view, found, err := c.cache.Get(ctx, raw)
		if err != nil {
			return Preview{}, err
		}
		if found {
			return view, nil
		}
	}
	res, err := c.FetchHTML(ctx, raw)
	if err != nil {
		return Preview{}, err
	}
	view := Parse(string(res.Body), res.FinalURL)
	if c.cache != nil {
		if err := c.cache.Set(ctx, raw, view, c.cacheTTL); err != nil {
			return Preview{}, err
		}
	}
	return view, nil
}

// FetchHTML downloads a bounded page through the same validated redirect and DNS policy as Preview.
func (c *Client) FetchHTML(ctx context.Context, raw string) (FetchedHTML, error) {
	return c.wire.Get(ctx, raw, webfetch.Request{Accept: c.accept, AllowTruncate: true,
		AcceptHeader: "text/html,application/xhtml+xml;q=0.9,*/*;q=0.1", AcceptLanguage: "en;q=0.9, *;q=0.5"})
}

// ValidateURL checks a preview target's URL syntax, scheme and literal host policy.
func ValidateURL(raw string, allowPrivate bool) (*url.URL, error) {
	return webfetch.Validate(raw, allowPrivate)
}

// ResolveURL resolves an ordinary HTTP or HTTPS link without issuing a network request.
func ResolveURL(relative, base string) string { return webfetch.ResolveLink(relative, base) }

func PrivateHost(host string) bool { return webfetch.PrivateHost(host) }

func PrivateAddress(address netip.Addr) bool { return webfetch.PrivateAddress(address) }

func CheckPublicHost(ctx context.Context, host string, resolver Resolver) error {
	return webfetch.CheckPublicHost(ctx, host, resolver)
}

func Parse(document, finalURL string) Preview {
	meta := webfetch.Head(document)
	host := ""
	if target, err := url.Parse(finalURL); err == nil {
		host = target.Hostname()
	}
	first := func(values ...string) string {
		for _, value := range values {
			if value != "" {
				return value
			}
		}
		return ""
	}
	og, name := meta.OpenGraph, meta.Names
	img := first(og["og:image"], og["og:image:url"], og["og:image:secure_url"], name["twitter:image"], name["twitter:image:src"])
	return Preview{
		Title:       first(og["og:title"], name["twitter:title"], meta.Title),
		Description: first(og["og:description"], name["twitter:description"], name["description"]),
		Image:       ResolveURL(img, finalURL), SiteName: first(og["og:site_name"], host), URL: finalURL,
		Type: first(og["og:type"], "website"), OEmbedURL: ResolveURL(meta.OEmbedURL, finalURL),
	}
}
