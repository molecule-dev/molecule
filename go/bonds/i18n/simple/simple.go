// Package simple implements mutable, application-scoped translation bundles.
package simple

import (
	"time"

	"github.com/molecule-dev/molecule/go/core/i18n"
)

// Provider stores locale translations behind a concurrency-safe lookup.
type Provider struct{ *i18n.Memory }

var _ i18n.Formatter = (*Provider)(nil)

// New creates a provider with English as the default fallback when unset.
func New(fallback string) *Provider {
	provider := &Provider{Memory: i18n.NewMemory(fallback)}
	if provider.Locale() != "en" {
		_ = provider.AddLocale(i18n.LocaleConfig{Code: "en", Name: "English", Direction: "ltr"})
	}
	return provider
}

// NewWithLocales installs application dictionaries at initialization.
func NewWithLocales(fallback string, locales ...i18n.LocaleConfig) (*Provider, error) {
	provider := New(fallback)
	for _, locale := range locales {
		if err := provider.AddLocale(locale); err != nil {
			return nil, err
		}
	}
	return provider, nil
}

// Exists checks the active locale and its English fallback.
func (p *Provider) Exists(key string) bool {
	if p.Memory.Exists(key) {
		return true
	}
	return p.Memory.ExistsIn(key, "en")
}

// FormatRelativeTime selects the unit before rounding, matching the simple bond.
func (p *Provider) FormatRelativeTime(when time.Time, options i18n.RelativeTimeOptions) (string, error) {
	options.PreciseThresholds = true
	return p.Memory.FormatRelativeTime(when, options)
}

// FormatDate preserves the simple bond's relative-time behavior when requested.
func (p *Provider) FormatDate(when time.Time, options i18n.DateFormatOptions) (string, error) {
	if options.Relative {
		return p.FormatRelativeTime(when, i18n.RelativeTimeOptions{Now: options.Now})
	}
	return p.Memory.FormatDate(when, options)
}
