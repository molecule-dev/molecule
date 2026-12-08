// Package simple implements mutable, application-scoped translation bundles.
package simple

import "github.com/molecule-dev/molecule/go/core/i18n"

// Provider stores locale translations behind a concurrency-safe lookup.
type Provider = i18n.Memory

var _ i18n.Provider = (*Provider)(nil)

// New creates a provider with English as the default fallback when unset.
func New(fallback string) *Provider {
	return i18n.NewMemory(fallback)
}
