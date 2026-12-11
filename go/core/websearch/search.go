// Package websearch defines provider-neutral public web search.
package websearch

import (
	"context"
	"errors"

	"github.com/molecule-dev/molecule/go/infrastructure/bond"
)

const Category = "web-search"

var (
	ErrQuery     = errors.New("web search: query must contain 1 to 400 characters")
	ErrUpstream  = errors.New("web search: upstream request failed")
	ErrRateLimit = errors.New("web search: vendor rate limit")
	ErrUnbonded  = errors.New("web search provider is not configured")
)

// Item is a search hit. Its URL and description are untrusted vendor data.
type Item struct {
	Title       string `json:"title"`
	URL         string `json:"url"`
	Description string `json:"description,omitempty"`
}

// Result contains the query and hits in provider relevance order.
type Result struct {
	Query   string `json:"query"`
	Results []Item `json:"results"`
}

// Options controls the localized result list.
type Options struct {
	Count      int
	Country    string
	SearchLang string

	// These flags distinguish explicit zero or empty options from provider defaults.
	CountSet      bool `json:"-"`
	CountrySet    bool `json:"-"`
	SearchLangSet bool `json:"-"`
}

// Config supplies defaults for those options when a provider is configured.
type Config = Options

// Provider searches the public web using its configured service.
type Provider interface {
	Name() string
	Search(context.Context, string, Options) (Result, error)
}

// SetProvider installs the default search provider in the application's registry.
func SetProvider(registry *bond.Registry, provider Provider) error {
	return bond.Replace(registry, Category, provider)
}

// GetProvider looks up an optional default search provider.
func GetProvider(registry *bond.Registry) (Provider, bool) {
	if registry == nil {
		return nil, false
	}
	return bond.Get[Provider](registry, Category)
}

// HasProvider reports whether the application can search the web.
func HasProvider(registry *bond.Registry) bool {
	_, found := GetProvider(registry)
	return found
}

// RequireProvider resolves the default provider or returns ErrUnbonded.
func RequireProvider(registry *bond.Registry) (Provider, error) {
	provider, found := GetProvider(registry)
	if !found {
		return nil, ErrUnbonded
	}
	return provider, nil
}
