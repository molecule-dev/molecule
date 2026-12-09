// Package locales provides the TypeScript locale catalogs embedded in Go.
package locales

import (
	"embed"
	"encoding/json"
	"fmt"
	"maps"
	"slices"
	"strings"

	"github.com/molecule-dev/molecule/go/core/i18n"
)

//go:embed data/*.json
var catalogs embed.FS

//go:embed resource-catalogs.json
var resourceCatalogs []byte

// CatalogsForResources returns the catalogs declared by the selected API packages.
func CatalogsForResources(names ...string) ([]string, error) {
	var assignments map[string][]string
	if err := json.Unmarshal(resourceCatalogs, &assignments); err != nil {
		return nil, fmt.Errorf("locales: decode resource catalog bindings: %w", err)
	}
	selected := make(map[string]struct{})
	for _, name := range names {
		for _, catalog := range assignments[name] {
			selected[catalog] = struct{}{}
		}
	}
	return slices.Sorted(maps.Keys(selected)), nil
}

// Bundle is a single language's exported translation dictionary.
type Bundle struct {
	Export   string            `json:"export"`
	Messages map[string]string `json:"messages"`
}

// Names returns all bundled catalogs in lexical order.
func Names() ([]string, error) {
	entries, err := catalogs.ReadDir("data")
	if err != nil {
		return nil, err
	}
	names := make([]string, 0, len(entries))
	for _, entry := range entries {
		names = append(names, strings.TrimSuffix(entry.Name(), ".json"))
	}
	return names, nil
}

// Load reads a catalog by package path suffix, for example "user".
func Load(name string) (map[string]Bundle, error) {
	if name == "" || strings.ContainsAny(name, "/\\.") {
		return nil, fmt.Errorf("locales: invalid catalog name")
	}
	source, err := catalogs.ReadFile("data/" + name + ".json")
	if err != nil {
		return nil, fmt.Errorf("locales: unknown catalog %q", name)
	}
	var result map[string]Bundle
	if err := json.Unmarshal(source, &result); err != nil {
		return nil, fmt.Errorf("locales: decode %q: %w", name, err)
	}
	return result, nil
}

// Catalog is an immutable language lookup assembled from selected bundles.
type Catalog struct{ provider *i18n.Memory }

// New assembles a catalog. Later names override earlier names for duplicate keys.
func New(names ...string) (*Catalog, error) {
	provider, err := NewTranslator(names...)
	if err != nil {
		return nil, err
	}
	return &Catalog{provider: provider}, nil
}

// NewTranslator creates an application-owned translator seeded from the named catalogs.
func NewTranslator(names ...string) (*i18n.Memory, error) {
	provider := i18n.NewMemory("en")
	for _, name := range names {
		bundles, err := Load(name)
		if err != nil {
			return nil, err
		}
		exports := make(map[string]i18n.Translations, len(bundles))
		for _, bundle := range bundles {
			messages := make(i18n.Translations, len(bundle.Messages))
			for key, value := range bundle.Messages {
				messages[key] = value
			}
			exports[bundle.Export] = messages
		}
		if err := provider.RegisterLocaleModule(exports); err != nil {
			return nil, fmt.Errorf("locales: register %q: %w", name, err)
		}
	}
	return provider, nil
}

// Match returns the first translation for a requested language, its base
// language, or English, taking language preferences in the caller's order.
func (c *Catalog) Match(key string, languages ...string) (string, bool) {
	if c.provider == nil {
		return "", false
	}
	return c.provider.Match(key, languages...)
}

// Languages returns the catalog's available language tags in lexical order.
func (c *Catalog) Languages() []string {
	if c.provider == nil {
		return nil
	}
	return c.provider.Languages()
}
