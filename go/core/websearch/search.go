// Package websearch defines provider-neutral public web search.
package websearch

import (
	"context"
	"errors"
)

const Category = "web-search"

var (
	ErrQuery     = errors.New("web search: query must contain 1 to 400 characters")
	ErrUpstream  = errors.New("web search: upstream request failed")
	ErrRateLimit = errors.New("web search: vendor rate limit")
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
}

// Provider searches the public web using its configured service.
type Provider interface {
	Name() string
	Search(context.Context, string, Options) (Result, error)
}
