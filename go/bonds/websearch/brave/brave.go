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
	"unicode/utf8"

	"github.com/molecule-dev/molecule/go/core/httpclient"
	"github.com/molecule-dev/molecule/go/core/websearch"
	"github.com/molecule-dev/molecule/go/internal/vendorwire"
	"github.com/molecule-dev/molecule/go/internal/wiretext"
	"github.com/molecule-dev/molecule/go/utilities/validation"
)

const defaultBaseURL = "https://api.search.brave.com"

var ErrMissingKey = errors.New("brave search: BRAVE_SEARCH_API_KEY is required")

// Error preserves the HTTP status without exposing the vendor response body.
type Error = vendorwire.Failure

type Config struct {
	APIKey   string `json:"-"`
	BaseURL  string
	Timeout  time.Duration
	Defaults websearch.Options
	Client   httpclient.Client `json:"-"`
}

type Provider struct {
	key            string
	defaults       websearch.Options
	transport      vendorwire.Transport
	environmentKey bool
}

var _ websearch.Provider = (*Provider)(nil)

func New(config Config) (*Provider, error) {
	if config.BaseURL == "" {
		config.BaseURL = defaultBaseURL
	}
	if config.Timeout == 0 {
		config.Timeout = 15 * time.Second
	}
	if config.Defaults.Count == 0 && !config.Defaults.CountSet {
		config.Defaults.Count = 5
	}
	transport, err := vendorwire.NewWithoutRedirects(config.BaseURL, config.Timeout, config.Client)
	if err != nil {
		return nil, err
	}
	return &Provider{key: config.APIKey, defaults: config.Defaults, transport: transport,
		environmentKey: strings.TrimRight(config.BaseURL, "/") == defaultBaseURL}, nil
}

func (Config) String() string        { return "Brave web search configuration" }
func (c Config) GoString() string    { return c.String() }
func (*Provider) String() string     { return "Brave web search provider" }
func (p *Provider) GoString() string { return p.String() }
func (*Provider) Name() string       { return "brave" }

func (p *Provider) Search(ctx context.Context, term string, options websearch.Options) (websearch.Result, error) {
	if len(term) > 1600 || !utf8.ValidString(term) || strings.TrimFunc(term, validation.JavaScriptWhitespace) == "" {
		return websearch.Result{}, &Error{Cause: websearch.ErrQuery}
	}
	if _, truncated := wiretext.Prefix(term, 400); truncated {
		return websearch.Result{}, &Error{Cause: websearch.ErrQuery}
	}
	if err := ctx.Err(); err != nil {
		return websearch.Result{}, err
	}
	key := p.key
	if key == "" && p.environmentKey {
		key = os.Getenv("BRAVE_SEARCH_API_KEY")
	}
	if key == "" {
		return websearch.Result{}, &Error{Cause: ErrMissingKey}
	}
	if options.Count == 0 && !options.CountSet {
		options.Count = p.defaults.Count
	}
	if options.Country == "" && !options.CountrySet {
		options.Country = p.defaults.Country
	}
	if options.SearchLang == "" && !options.SearchLangSet {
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
	header.Set("X-Subscription-Token", key)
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
