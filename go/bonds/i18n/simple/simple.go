// Package simple implements mutable, application-scoped translation bundles.
package simple

import (
	"maps"
	"slices"
	"strings"
	"sync"

	"github.com/molecule-dev/molecule/go/core/i18n"
)

// Provider stores locale translations behind a concurrency-safe lookup.
type Provider struct {
	mu       sync.RWMutex
	messages map[string]map[string]string
	fallback string
}

var _ i18n.Provider = (*Provider)(nil)

// New creates a provider with English as the default fallback when unset.
func New(fallback string) *Provider {
	fallback = normalize(fallback)
	if fallback == "" {
		fallback = "en"
	}
	return &Provider{messages: make(map[string]map[string]string), fallback: fallback}
}

// Add merges a dictionary into an existing locale.
func (p *Provider) Add(locale string, messages map[string]string) {
	locale = normalize(locale)
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.messages[locale] == nil {
		p.messages[locale] = make(map[string]string)
	}
	for key, message := range messages {
		p.messages[locale][key] = message
	}
}

// Match resolves language tags in preference order, with a locale fallback.
func (p *Provider) Match(key string, languages ...string) (string, bool) {
	p.mu.RLock()
	defer p.mu.RUnlock()
	for _, locale := range languages {
		locale = normalize(locale)
		if message, ok := p.messages[locale][key]; ok {
			return message, true
		}
		base, _, regional := strings.Cut(locale, "-")
		if regional {
			if message, ok := p.messages[base][key]; ok {
				return message, true
			}
		}
	}
	message, ok := p.messages[p.fallback][key]
	return message, ok
}

// Languages returns a snapshot of registered locale tags.
func (p *Provider) Languages() []string {
	p.mu.RLock()
	defer p.mu.RUnlock()
	return slices.Sorted(maps.Keys(p.messages))
}

func normalize(language string) string {
	return strings.ToLower(strings.ReplaceAll(strings.TrimSpace(language), "_", "-"))
}
