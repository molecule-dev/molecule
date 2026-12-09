package locales_test

import (
	"slices"
	"strings"
	"testing"

	"github.com/molecule-dev/molecule/go/locales"
)

func TestResourceCatalogSelectionFollowsPublishedMetadata(t *testing.T) {
	names, err := locales.CatalogsForResources(
		"@molecule/api-resource-property", "@molecule/api-resource-user", "@molecule/api-trash",
		"@molecule/api-resource-property", "@molecule/api-resource-unknown",
	)
	if err != nil || !slices.Equal(names, []string{"property", "trash", "user", "user-payments"}) {
		t.Fatalf("resource catalog selection got %v: %v", names, err)
	}
}

func TestEmbeddedLocaleCatalog(t *testing.T) {
	names, err := locales.Names()
	if err != nil || len(names) == 0 {
		t.Fatalf("embedded catalog names: %v %v", names, err)
	}
	for _, name := range names {
		t.Run(name, func(t *testing.T) {
			bundles, err := locales.Load(name)
			if err != nil {
				t.Fatal(err)
			}
			en, ok := bundles["en"]
			if !ok || en.Export == "" || len(en.Messages) == 0 {
				t.Fatal("catalog has no English translation export")
			}
			catalog, err := locales.New(name)
			if err != nil || len(catalog.Languages()) != len(bundles) {
				t.Fatalf("could not load all catalog languages: %v", err)
			}
			for language, bundle := range bundles {
				if bundle.Export == "" || len(bundle.Messages) == 0 {
					t.Fatalf("incomplete %s dictionary", language)
				}
				for key, want := range bundle.Messages {
					got, ok := catalog.Match(key, language)
					if !ok || got != want {
						t.Fatalf("could not resolve %s translation %s", language, key)
					}
				}
			}
			for key, want := range en.Messages {
				got, ok := catalog.Match(key, "zz-unknown")
				if !ok || got != want {
					t.Fatalf("missing English fallback for %s", key)
				}
			}
		})
	}
}

func TestLocaleFallbackOrder(t *testing.T) {
	catalog, err := locales.New("user")
	if err != nil {
		t.Fatal(err)
	}
	bundles, err := locales.Load("user")
	if err != nil {
		t.Fatal(err)
	}
	const key = "user.error.invalidCredentials"
	want, ok := bundles["fr"].Messages[key]
	if !ok || want == "" {
		t.Fatal("missing French test translation")
	}
	if got, ok := catalog.Match(key, "zz-unknown", strings.ToUpper("fr-CA")); !ok || got != want {
		t.Fatal("did not resolve French regional fallback")
	}
}
