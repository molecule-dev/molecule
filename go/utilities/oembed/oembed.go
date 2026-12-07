// Package oembed discovers and normalizes bounded oEmbed responses.
package oembed

import (
	"bytes"
	"context"
	"encoding/json"
	"net/url"
	"regexp"
	"strconv"
	"time"

	"github.com/molecule-dev/molecule/go/internal/webfetch"
)

const DefaultUserAgent = "Mozilla/5.0 (compatible; OEmbedBot/1.0)"

const (
	NoEndpoint webfetch.Code = "no-oembed-endpoint"
	Invalid    webfetch.Code = "invalid-oembed-payload"
)

type Failure = webfetch.Failure
type Response map[string]any

type Cache interface {
	Get(context.Context, string) (Response, bool, error)
	Set(context.Context, string, Response, time.Duration) error
}

type Provider struct {
	Name     string
	Match    *regexp.Regexp
	Endpoint string
}

type Config struct {
	Timeout, CacheTTL    time.Duration
	MaxBodyBytes         int64
	MaxRedirects         *int
	UserAgent            string
	AllowPrivateNetworks bool
	Providers            []Provider
	MaxWidth, MaxHeight  int
	Cache                Cache
}

type Client struct {
	doc, json *webfetch.Client
	providers []Provider
	width     int
	height    int
	cache     Cache
	cacheTTL  time.Duration
}

var known = []Provider{
	{"YouTube", regexp.MustCompile(`(?i)^https?://(?:www\.)?youtube\.com/(?:watch\?|embed/|shorts/|playlist\?)`), "https://www.youtube.com/oembed?format=json"},
	{"YouTube", regexp.MustCompile(`(?i)^https?://youtu\.be/`), "https://www.youtube.com/oembed?format=json"},
	{"Vimeo", regexp.MustCompile(`(?i)^https?://(?:www\.)?vimeo\.com/(?:\d+|channels/|groups/)`), "https://vimeo.com/api/oembed.json"},
	{"Twitter", regexp.MustCompile(`(?i)^https?://(?:www\.)?(?:twitter\.com|x\.com)/[^/]+/status/\d+`), "https://publish.twitter.com/oembed?format=json"},
	{"SoundCloud", regexp.MustCompile(`(?i)^https?://(?:www\.)?soundcloud\.com/`), "https://soundcloud.com/oembed?format=json"},
	{"Spotify", regexp.MustCompile(`(?i)^https?://open\.spotify\.com/(?:track|album|artist|playlist|episode|show)/`), "https://open.spotify.com/oembed"},
	{"CodePen", regexp.MustCompile(`(?i)^https?://codepen\.io/[^/]+/(?:pen|details|full)/`), "https://codepen.io/api/oembed?format=json"},
}

func New(config Config) (*Client, error) {
	if config.UserAgent == "" {
		config.UserAgent = DefaultUserAgent
	}
	if config.CacheTTL == 0 {
		config.CacheTTL = 10 * time.Minute
	}
	if config.CacheTTL < 0 || config.MaxWidth < 0 || config.MaxHeight < 0 {
		return nil, &webfetch.Failure{Code: Invalid}
	}
	for _, provider := range config.Providers {
		if provider.Match == nil {
			return nil, &webfetch.Failure{Code: Invalid}
		}
		if _, err := webfetch.Validate(provider.Endpoint, config.AllowPrivateNetworks); err != nil {
			return nil, err
		}
	}
	web := webfetch.Config{Timeout: config.Timeout, MaxBodyBytes: config.MaxBodyBytes, MaxRedirects: config.MaxRedirects,
		UserAgent: config.UserAgent, AllowPrivate: config.AllowPrivateNetworks}
	doc, err := webfetch.New(web)
	if err != nil {
		return nil, err
	}
	if web.MaxBodyBytes == 0 {
		web.MaxBodyBytes = 256 << 10
	}
	api, err := webfetch.New(web)
	if err != nil {
		return nil, err
	}
	providers := append(append([]Provider(nil), config.Providers...), known...)
	return &Client{doc: doc, json: api, providers: providers, width: config.MaxWidth, height: config.MaxHeight,
		cache: config.Cache, cacheTTL: config.CacheTTL}, nil
}

func (c *Client) Fetch(ctx context.Context, raw string) (Response, error) {
	if err := c.doc.Validate(raw); err != nil {
		return nil, err
	}
	if c.cache != nil {
		value, found, err := c.cache.Get(ctx, raw)
		if err != nil {
			return nil, err
		}
		if found {
			return value, nil
		}
	}
	target, err := c.endpoint(ctx, raw)
	if err != nil {
		return nil, err
	}
	reply, err := c.json.Get(ctx, target, webfetch.Request{Accept: []string{"application/json", "text/javascript", "application/javascript"}})
	if err != nil {
		return nil, err
	}
	data, err := Parse(reply.Body)
	if err != nil {
		return nil, err
	}
	if c.cache != nil {
		if err := c.cache.Set(ctx, raw, data, c.cacheTTL); err != nil {
			return nil, err
		}
	}
	return data, nil
}

func (c *Client) endpoint(ctx context.Context, raw string) (string, error) {
	for _, provider := range c.providers {
		if provider.Match.MatchString(raw) {
			return Endpoint(provider.Endpoint, raw, c.width, c.height)
		}
	}
	page, err := c.doc.Get(ctx, raw, webfetch.Request{Accept: []string{"text/html", "application/xhtml+xml"}, AllowTruncate: true})
	if err != nil {
		return "", err
	}
	meta := webfetch.Head(string(page.Body))
	link := webfetch.ResolveLink(meta.OEmbedURL, page.FinalURL)
	if link == "" {
		return "", &webfetch.Failure{Code: NoEndpoint}
	}
	return Endpoint(link, "", c.width, c.height)
}

func Endpoint(endpoint, source string, width, height int) (string, error) {
	address, err := webfetch.Validate(endpoint, true)
	if err != nil {
		return "", err
	}
	values := address.Query()
	if source != "" {
		values.Set("url", source)
	}
	if width > 0 {
		values.Set("maxwidth", strconv.Itoa(width))
	}
	if height > 0 {
		values.Set("maxheight", strconv.Itoa(height))
	}
	address.RawQuery = values.Encode()
	return address.String(), nil
}

func Parse(raw []byte) (Response, error) {
	if len(raw) > 32<<20 || !json.Valid(raw) {
		return nil, &webfetch.Failure{Code: Invalid}
	}
	decoder := json.NewDecoder(bytes.NewReader(raw))
	decoder.UseNumber()
	var data Response
	if err := decoder.Decode(&data); err != nil {
		return nil, &webfetch.Failure{Code: Invalid}
	}
	kind, _ := data["type"].(string)
	switch kind {
	case "photo", "video", "link", "rich":
	default:
		return nil, &webfetch.Failure{Code: Invalid}
	}
	if _, ok := data["version"].(string); !ok {
		data["version"] = "1.0"
	}
	if markup, ok := data["html"].(string); ok {
		data["html"] = Sanitize(markup)
	} else {
		delete(data, "html")
	}
	for _, key := range []string{"width", "height", "thumbnail_width", "thumbnail_height", "cache_age"} {
		if text, ok := data[key].(string); ok && text != "" {
			if n, err := strconv.ParseUint(text, 10, 53); err == nil {
				data[key] = n
			}
		}
	}
	for _, key := range []string{"url", "thumbnail_url", "provider_url", "author_url"} {
		if raw, ok := data[key].(string); ok {
			address, err := url.Parse(raw)
			if err != nil || address.User != nil || address.Hostname() == "" || address.Scheme != "https" && address.Scheme != "http" {
				delete(data, key)
			}
		}
	}
	return data, nil
}
