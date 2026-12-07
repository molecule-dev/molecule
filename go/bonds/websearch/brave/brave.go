// Package brave implements Brave's Web Search API.
package brave

import (
	"context"
	"errors"
	"net/http"
	"net/url"
	"os"
	"strconv"
	"strings"
	"time"
	"unicode/utf16"

	"github.com/molecule-dev/molecule/go/core/httpclient"
	"github.com/molecule-dev/molecule/go/core/websearch"
	"github.com/molecule-dev/molecule/go/internal/vendorwire"
)

type Config struct {
	APIKey, BaseURL string
	Timeout         time.Duration
	Defaults        websearch.Options
	Client          httpclient.Client
}

type Provider struct {
	key       string
	defaults  websearch.Options
	transport vendorwire.Transport
}

var _ websearch.Provider = (*Provider)(nil)

func New(config Config) (*Provider, error) {
	if config.APIKey == "" {
		config.APIKey = os.Getenv("BRAVE_SEARCH_API_KEY")
	}
	if config.BaseURL == "" {
		config.BaseURL = "https://api.search.brave.com"
	}
	if config.Timeout == 0 {
		config.Timeout = 15 * time.Second
	}
	if config.Defaults.Count == 0 {
		config.Defaults.Count = 5
	}
	transport, err := vendorwire.New(config.BaseURL, config.Timeout, config.Client)
	if err != nil {
		return nil, err
	}
	return &Provider{key: config.APIKey, defaults: config.Defaults, transport: transport}, nil
}

func (*Provider) Name() string { return "brave" }

func (p *Provider) Search(ctx context.Context, term string, options websearch.Options) (websearch.Result, error) {
	if strings.TrimSpace(term) == "" || len(term) > 1600 || len(utf16.Encode([]rune(term))) > 400 {
		return websearch.Result{}, websearch.ErrQuery
	}
	if p.key == "" {
		return websearch.Result{}, errors.New("brave search: BRAVE_SEARCH_API_KEY is required")
	}
	if options.Count == 0 {
		options.Count = p.defaults.Count
	}
	if options.Country == "" {
		options.Country = p.defaults.Country
	}
	if options.SearchLang == "" {
		options.SearchLang = p.defaults.SearchLang
	}
	count := min(20, max(1, options.Count))
	query := url.Values{"q": {term}, "count": {strconv.Itoa(count)}}
	if options.Country != "" {
		query.Set("country", options.Country)
	}
	if options.SearchLang != "" {
		query.Set("search_lang", options.SearchLang)
	}
	header := make(http.Header)
	header.Set("X-Subscription-Token", p.key)
	type result struct {
		Query struct{ Original *string }
		Web   struct{ Results []websearch.Item }
	}
	data, _, err := vendorwire.Read[result](ctx, p.transport, "/res/v1/web/search", query, header, websearch.ErrUpstream, websearch.ErrRateLimit)
	if err != nil {
		return websearch.Result{}, err
	}
	if data.Query.Original != nil {
		term = *data.Query.Original
	}
	items := data.Web.Results
	if items == nil {
		items = []websearch.Item{}
	}
	return websearch.Result{Query: term, Results: items}, nil
}
