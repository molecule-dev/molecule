// Package airag defines corpus ingestion and grounded answers.
package airag

import (
	"context"
	"errors"

	"github.com/molecule-dev/molecule/go/core/ai"
	"github.com/molecule-dev/molecule/go/core/vectorstore"
	"github.com/molecule-dev/molecule/go/infrastructure/bond"
	"github.com/molecule-dev/molecule/go/utilities/semanticsearch"
)

const Category = "ai-rag"

var ErrUnbonded = errors.New("RAG provider is not configured")

type Document = semanticsearch.Document
type IngestInput = semanticsearch.IndexInput
type IngestResult = semanticsearch.IndexResult
type RemoveInput = semanticsearch.RemoveInput

type QueryInput struct {
	Collection string               `json:"collection"`
	Query      string               `json:"query"`
	TopK       int                  `json:"topK,omitempty"`
	Filters    []vectorstore.Filter `json:"filter,omitempty"`
	MinScore   *float64             `json:"minScore,omitempty"`
	System     string               `json:"system,omitempty"`
	Model      string               `json:"model,omitempty"`
	Provider   string               `json:"provider,omitempty"`
}

type QueryResult struct {
	Answer  string               `json:"answer"`
	Sources []semanticsearch.Hit `json:"sources"`
	Usage   *ai.Usage            `json:"usage,omitempty"`
}

type Provider interface {
	Name() string
	Ingest(context.Context, IngestInput) (IngestResult, error)
	Query(context.Context, QueryInput) (QueryResult, error)
	Remove(context.Context, RemoveInput) error
}

func SetProvider(registry *bond.Registry, provider Provider) error {
	return bond.Replace(registry, Category, provider)
}

func SetNamedProvider(registry *bond.Registry, name string, provider Provider) error {
	return bond.ReplaceNamed(registry, Category, name, provider)
}

func GetProvider(registry *bond.Registry) (Provider, bool) {
	if registry == nil {
		return nil, false
	}
	return bond.Get[Provider](registry, Category)
}

func GetProviderByName(registry *bond.Registry, name string) (Provider, bool) {
	if registry == nil {
		return nil, false
	}
	return bond.GetNamed[Provider](registry, Category, name)
}

func HasProvider(registry *bond.Registry, name string) bool {
	if name == "" {
		_, ok := GetProvider(registry)
		return ok
	}
	_, ok := GetProviderByName(registry, name)
	return ok
}

func RequireProvider(registry *bond.Registry) (Provider, error) {
	if provider, ok := GetProvider(registry); ok {
		return provider, nil
	}
	return nil, ErrUnbonded
}

func NamedProviders(registry *bond.Registry) (map[string]Provider, error) {
	if registry == nil {
		return map[string]Provider{}, nil
	}
	return bond.Named[Provider](registry, Category)
}
