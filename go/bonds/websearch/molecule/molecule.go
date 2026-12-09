// Package molecule implements molecule.dev's hosted web search.
package molecule

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/netip"
	"net/url"
	"os"
	"strings"
	"time"
	"unicode/utf16"

	"github.com/molecule-dev/molecule/go/bonds/http/nethttp"
	"github.com/molecule-dev/molecule/go/core/httpclient"
	"github.com/molecule-dev/molecule/go/core/secrets"
	"github.com/molecule-dev/molecule/go/core/websearch"
	"github.com/molecule-dev/molecule/go/internal/hostedwire"
)

const (
	DefaultServicesURL = hostedwire.DefaultServicesURL
	MaxQueryCharacters = 400
	MaxResultCount     = 20
)

type Config = hostedwire.Config

// SecretDefinitions describes the hosted web search project key.
func SecretDefinitions() []secrets.Definition { return hostedwire.ProjectSecretDefinitions() }

type Provider struct {
	key, endpoint string
	timeout       time.Duration
	client        httpclient.Client
}

var _ websearch.Provider = (*Provider)(nil)

// ServiceError reports a status and stable machine-readable error key.
type ServiceError struct {
	Status   int
	ErrorKey string
	cause    error
}

func (e *ServiceError) Error() string {
	hint := ""
	switch e.Status {
	case http.StatusUnauthorized:
		hint = " Check the project API key and its broker or broker:web-search scope."
	case http.StatusPaymentRequired:
		hint = " The project has used its included allowance."
	case http.StatusRequestEntityTooLarge:
		hint = " Queries can contain up to 400 characters."
	case http.StatusTooManyRequests:
		hint = " Retry after the service's rate limit resets."
	case http.StatusServiceUnavailable:
		hint = " The service is temporarily unavailable."
	}
	return fmt.Sprintf("molecule web search failed (HTTP %d).%s", e.Status, hint)
}

func (e *ServiceError) Unwrap() error { return e.cause }

func trustedHTTP(host string) bool {
	host = strings.ToLower(host)
	if host == "localhost" || strings.HasSuffix(host, ".docker.internal") {
		return true
	}
	ip, err := netip.ParseAddr(host)
	return err == nil && (ip.IsLoopback() || ip.Is4() && ip.IsPrivate())
}

func New(config Config) (*Provider, error) {
	if config.ServicesURL == "" {
		config.ServicesURL = os.Getenv("MOLECULE_SERVICES_URL")
		if config.ServicesURL == "" {
			config.ServicesURL = DefaultServicesURL
		}
	}
	base := strings.TrimRight(config.ServicesURL, "/")
	target, err := url.Parse(base)
	if err != nil || target.Hostname() == "" || target.User != nil || target.RawQuery != "" || target.ForceQuery ||
		target.Fragment != "" || config.Timeout < 0 {
		return nil, errors.New("molecule web search: invalid services URL or timeout")
	}
	if target.Scheme != "https" && (target.Scheme != "http" || !trustedHTTP(target.Hostname())) {
		return nil, errors.New("molecule web search: HTTPS is required outside loopback and private service networks")
	}
	if config.Timeout == 0 {
		config.Timeout = 15 * time.Second
	}
	if config.Client == nil {
		config.Client, err = nethttp.New(nethttp.Config{
			BaseURL: base, Timeout: config.Timeout, MaxResponseBytes: 4 << 20, RejectRedirects: true,
		})
		if err != nil {
			return nil, err
		}
	}
	return &Provider{key: hostedwire.ProjectKey(config.APIKey, base), endpoint: base + "/web-search/search", timeout: config.Timeout, client: config.Client}, nil
}

func (*Provider) Name() string       { return "molecule" }
func (*Provider) String() string     { return "Molecule hosted web search provider" }
func (p *Provider) GoString() string { return p.String() }

func (p *Provider) Search(ctx context.Context, query string, opts websearch.Options) (websearch.Result, error) {
	if len(query) > 4*MaxQueryCharacters || len(utf16.Encode([]rune(query))) > MaxQueryCharacters {
		return websearch.Result{}, &ServiceError{
			Status: http.StatusRequestEntityTooLarge, ErrorKey: "hostedServices.error.inputTooLarge", cause: websearch.ErrQuery,
		}
	}
	if p.key == "" {
		return websearch.Result{}, &ServiceError{
			Status: http.StatusUnauthorized, ErrorKey: "hostedServices.error.tokenInvalid", cause: websearch.ErrUpstream,
		}
	}
	body := struct {
		Query      string  `json:"query"`
		Count      *int    `json:"count,omitempty"`
		Country    *string `json:"country,omitempty"`
		SearchLang *string `json:"searchLang,omitempty"`
	}{Query: query}
	if opts.Count != 0 || opts.CountSet {
		body.Count = &opts.Count
	}
	if opts.Country != "" || opts.CountrySet {
		body.Country = &opts.Country
	}
	if opts.SearchLang != "" || opts.SearchLangSet {
		body.SearchLang = &opts.SearchLang
	}
	headers := make(http.Header)
	headers.Set("Authorization", "Bearer "+p.key)
	headers.Set("Content-Type", "application/json")
	response, err := p.client.Do(ctx, httpclient.Request{
		Method: http.MethodPost, URL: p.endpoint, Header: headers, Body: body, Timeout: p.timeout,
	})
	if ctx.Err() != nil {
		return websearch.Result{}, ctx.Err()
	}
	if err != nil || response.Status < 200 || response.Status >= 300 {
		failure := &ServiceError{Status: response.Status, cause: websearch.ErrUpstream}
		if response.Status == http.StatusTooManyRequests {
			failure.cause = websearch.ErrRateLimit
		}
		var problem struct {
			Key string `json:"errorKey"`
		}
		if json.Unmarshal(response.Body, &problem) == nil && len(problem.Key) <= 128 {
			failure.ErrorKey = problem.Key
		}
		return websearch.Result{}, failure
	}
	if len(response.Body) == 0 {
		return websearch.Result{}, nil
	}
	var result websearch.Result
	if err := json.Unmarshal(response.Body, &result); err != nil {
		return websearch.Result{}, &ServiceError{Status: response.Status, cause: websearch.ErrUpstream}
	}
	return result, nil
}
