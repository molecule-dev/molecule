// Package i18n defines locale-aware translation used by API resources.
package i18n

import (
	"fmt"
	"regexp"

	"github.com/molecule-dev/molecule/go/infrastructure/bond"
)

// Category is the translation provider bond category.
const Category = "i18n"

// Provider resolves the first available locale translation for a key.
type Provider interface {
	Match(key string, languages ...string) (string, bool)
}

// SetProvider installs an application-wide translation provider.
func SetProvider(registry *bond.Registry, provider Provider) error {
	return bond.Replace(registry, Category, provider)
}

// GetProvider resolves the translation provider for this application.
func GetProvider(registry *bond.Registry) (Provider, bool) {
	return bond.GetSingleton[Provider](registry, Category)
}

// Options supplies preferred locales and an application-owned fallback.
type Options struct {
	Languages    []string
	Fallback     string
	DefaultValue *string
}

var placeholder = regexp.MustCompile(`\{\{\s*([A-Za-z0-9_.-]+)\s*\}\}`)

// Translate looks up text and interpolates stringable runtime values.
func Translate(provider Provider, key string, values map[string]any, options Options) string {
	text, found := "", false
	if provider != nil {
		text, found = provider.Match(key, options.Languages...)
	}
	if !found {
		text = options.Fallback
		if text == "" {
			text = key
		}
		if options.DefaultValue != nil {
			text = *options.DefaultValue
		}
	}
	return Interpolate(text, values)
}

// Interpolate substitutes placeholders using application data.
func Interpolate(text string, values map[string]any) string {
	if values == nil {
		return text
	}
	return placeholder.ReplaceAllStringFunc(text, func(match string) string {
		name := placeholder.FindStringSubmatch(match)[1]
		value, ok := values[name]
		if !ok {
			return match
		}
		return fmt.Sprint(value)
	})
}
