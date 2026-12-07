// Package locales provides the TypeScript locale catalogs embedded in Go.
package locales

import (
	"embed"
	"encoding/json"
	"fmt"
	"maps"
	"slices"
	"strings"
)

//go:embed data/*.json
var catalogs embed.FS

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
type Catalog struct{ messages map[string]map[string]string }

// New assembles a catalog. Later names override earlier names for duplicate keys.
func New(names ...string) (*Catalog, error) {
	result := &Catalog{messages: make(map[string]map[string]string)}
	for _, name := range names {
		bundles, err := Load(name)
		if err != nil {
			return nil, err
		}
		for language, bundle := range bundles {
			key := normalize(language)
			if result.messages[key] == nil {
				result.messages[key] = make(map[string]string)
			}
			maps.Copy(result.messages[key], bundle.Messages)
		}
	}
	return result, nil
}

// Match returns the first translation for a requested language, its base
// language, or English, taking language preferences in the caller's order.
func (c *Catalog) Match(key string, languages ...string) (string, bool) {
	for _, language := range languages {
		language = normalize(language)
		if value, ok := c.messages[language][key]; ok {
			return value, true
		}
		if base, _, regional := strings.Cut(language, "-"); regional {
			if value, ok := c.messages[base][key]; ok {
				return value, true
			}
		}
	}
	value, ok := c.messages["en"][key]
	return value, ok
}

// Languages returns the catalog's available language tags in lexical order.
func (c *Catalog) Languages() []string { return slices.Sorted(maps.Keys(c.messages)) }

func normalize(language string) string {
	return strings.ToLower(strings.ReplaceAll(strings.TrimSpace(language), "_", "-"))
}
