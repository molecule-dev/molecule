// Package i18n defines locale-aware translation used by API resources.
package i18n

import (
	"fmt"
	"maps"
	"regexp"
	"time"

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

// DefaultProvider resolves a provider or installs an application-scoped English fallback.
func DefaultProvider(registry *bond.Registry) (Provider, error) {
	if existing, found := GetProvider(registry); found {
		return existing, nil
	}
	provider := NewMemory("en")
	if registry == nil {
		return provider, nil
	}
	if err := bond.Register[Provider](registry, Category, provider); err != nil {
		if existing, found := GetProvider(registry); found {
			return existing, nil
		}
		return nil, err
	}
	return provider, nil
}

// Options supplies preferred locales and an application-owned fallback.
type Options struct {
	Languages    []string
	Fallback     string
	DefaultValue *string
	Count        *float64
}

// Formatter exposes the presentation capabilities of a translation provider.
type Formatter interface {
	Provider
	FormatNumber(float64, NumberFormatOptions) (string, error)
	FormatDate(time.Time, DateFormatOptions) (string, error)
	FormatRelativeTime(time.Time, RelativeTimeOptions) (string, error)
	FormatList([]string, ListType) string
	Direction() string
}

// PluralProvider resolves a translation using the caller's cardinal count.
type PluralProvider interface {
	MatchPlural(key string, count float64, languages ...string) (string, bool)
}

var placeholder = regexp.MustCompile(`\{\{\s*([A-Za-z0-9_.-]+)\s*\}\}`)

// Translate looks up text and interpolates stringable runtime values.
func Translate(provider Provider, key string, values map[string]any, options Options) string {
	text, found := "", false
	if provider != nil {
		if plural, ok := provider.(PluralProvider); ok && options.Count != nil {
			text, found = plural.MatchPlural(key, *options.Count, options.Languages...)
		} else {
			text, found = provider.Match(key, options.Languages...)
		}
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
	if options.Count != nil {
		interpolation := make(map[string]any, len(values)+1)
		interpolation["count"] = *options.Count
		maps.Copy(interpolation, values)
		values = interpolation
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
			return "{{" + name + "}}"
		}
		if date, ok := value.(time.Time); ok {
			if formatted, err := FormatDate(date, "en", DateFormatOptions{}); err == nil {
				return formatted
			}
		}
		return fmt.Sprint(value)
	})
}
