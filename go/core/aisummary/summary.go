// Package aisummary defines provider-independent text summaries.
package aisummary

import (
	"context"
	"errors"

	"github.com/molecule-dev/molecule/go/core/ai"
	"github.com/molecule-dev/molecule/go/infrastructure/bond"
)

const Category = "ai-summarization"

var (
	ErrInput      = errors.New("AI summarization: invalid text or options")
	ErrNoProvider = errors.New("AI summarization: bond a provider before summarizing text")
)

type Format string

const (
	Paragraph Format = "paragraph"
	Bullets   Format = "bullets"
	TLDR      Format = "tldr"
)

type Input struct {
	Text      string `json:"text"`
	MaxLength int    `json:"maxLength,omitempty"`
	MaxWords  int    `json:"maxWords,omitempty"`
	Sentences int    `json:"sentences,omitempty"`
	Attempts  int    `json:"attempts,omitempty"`
	Format    Format `json:"format,omitempty"`
	Focus     string `json:"focus,omitempty"`
	Model     string `json:"model,omitempty"`
	Provider  string `json:"provider,omitempty"`
}

type Result struct {
	Summary   string    `json:"summary"`
	Usage     *ai.Usage `json:"usage,omitempty"`
	WithinCap *bool     `json:"withinCap,omitempty"`
	Attempts  int       `json:"attempts,omitempty"`
}

type Provider interface {
	Name() string
	Summarize(context.Context, Input) (Result, error)
}

// SetProvider installs or replaces the application's default summarizer.
func SetProvider(registry *bond.Registry, provider Provider) error {
	return bond.Replace(registry, Category, provider)
}

// SetNamedProvider fills a vacant default and installs the named summarizer.
func SetNamedProvider(registry *bond.Registry, name string, provider Provider) error {
	return bond.ReplaceNamedWithDefault(registry, Category, name, provider)
}

// GetProvider returns the default or the only available named summarizer.
func GetProvider(registry *bond.Registry) (Provider, bool) {
	return bond.Get[Provider](registry, Category)
}

// GetProviderByName finds a summarizer explicitly registered under name.
func GetProviderByName(registry *bond.Registry, name string) (Provider, bool) {
	return bond.GetNamed[Provider](registry, Category, name)
}

// GetAllProviders returns the application's named summarizers.
func GetAllProviders(registry *bond.Registry) (map[string]Provider, error) {
	return bond.Named[Provider](registry, Category)
}

// HasProvider reports whether the default summarizer can be resolved.
func HasProvider(registry *bond.Registry) bool {
	_, ok := GetProvider(registry)
	return ok
}

// HasNamedProvider reports whether the application has a summarizer under name.
func HasNamedProvider(registry *bond.Registry, name string) bool {
	_, ok := GetProviderByName(registry, name)
	return ok
}

// RequireProvider reports a configuration error if a default cannot be resolved.
func RequireProvider(registry *bond.Registry) (Provider, error) {
	if provider, ok := GetProvider(registry); ok {
		return provider, nil
	}
	return nil, ErrNoProvider
}
