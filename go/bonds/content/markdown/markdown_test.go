package markdown

import (
	"errors"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"github.com/molecule-dev/molecule/go/core/content"
	"github.com/molecule-dev/molecule/go/infrastructure/bond"
)

func TestMarkdownFrontMatterContract(t *testing.T) {
	provider := New(Config{})
	registry := new(bond.Registry)
	if err := bond.Register[content.Provider](registry, content.Category, provider); err != nil {
		t.Fatal(err)
	}
	bonded, ok := bond.Get[content.Provider](registry, content.Category)
	if !ok || bonded.Name() != "markdown" {
		t.Fatal("typed Markdown provider did not bind")
	}
	source := content.Source{Path: "Go-Record.MD", Text: "\uFEFF---\r\ntitle: Go release\r\nslug: go-release\r\ndate: 2026-12-07T19:50:12.345+02:00\r\ndraft: false\r\ntags: [go-release, go-content]\r\n---\r\n\r\n# Go release\r\n"}
	item, err := bonded.Parse(source, content.Options{RequiredFields: []string{"title", "tags"}})
	if err != nil || item.Slug != "go-release" || item.Draft || item.Body != "# Go release\n" || item.Path != source.Path ||
		item.Date != "2026-12-07T17:50:12.345Z" || item.FrontMatter["date"] != "2026-12-07T19:50:12.345+02:00" || item.Title == nil || *item.Title != "Go release" {
		t.Fatalf("invalid Markdown wire result: %#v %v", item, err)
	}
	plain, err := bonded.Parse(content.Source{Path: "GO-PLAIN.MD", Text: "\uFEFF# Go plain\r\n"}, content.Options{})
	if err != nil || plain.Slug != "go-plain" || plain.Body != "# Go plain\r\n" || plain.FrontMatter == nil || len(plain.FrontMatter) != 0 || plain.Title != nil {
		t.Fatal("plain Markdown was not preserved")
	}
	for _, test := range []struct{ source, reason string }{
		{"---\ntitle: x\n", "never closed"},
		{"---\n[one]\n---", "mapping"},
		{"---\ntitle: [\n---", "not valid YAML"},
		{"---\ntitle: ok\ntitle: missing\n---", "not valid YAML"},
		{"---\nslug: Go_upper\n---", "lowercase"},
		{"---\ndate: invalid\n---", "is not a date"},
		{"---\ndraft: 'true'\n---", "must be true or false"},
	} {
		_, err := bonded.Parse(content.Source{Path: "go-malformed.md", Text: test.source}, content.Options{})
		var invalid *content.ValidationError
		if !errors.As(err, &invalid) || invalid.Code() != content.ValidationCode || invalid.Path != "go-malformed.md" || !strings.Contains(invalid.Reason, test.reason) {
			t.Fatalf("invalid document did not produce a typed error containing %q", test.reason)
		}
	}
	if _, err := bonded.Parse(content.Source{Path: "go-missing.md", Text: "---\ntitle: '   '\n---"}, content.Options{RequiredFields: []string{"title"}}); err == nil {
		t.Fatal("whitespace satisfied a required field")
	}
}

func TestMarkdownDirectoryContract(t *testing.T) {
	root := t.TempDir()
	write := func(path, source string) {
		t.Helper()
		if err := os.WriteFile(filepath.Join(root, path), []byte(source), 0600); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.Mkdir(filepath.Join(root, "go-nested"), 0700); err != nil {
		t.Fatal(err)
	}
	write("go-nested/go-early.MARKDOWN", "---\nslug: go-nested\ndate: 2026-12-01\n---\nNested")
	write("go-late.md", "---\ndate: 2026-12-07\n---\nLate")
	write("go-draft.md", "---\ndraft: true\ndate: 2026-12-08\n---\nDraft")
	write("go-skip.txt", "---broken---")
	provider := New(Config{})
	slugs := func(items []content.Record) []string {
		values := make([]string, 0, len(items))
		for _, item := range items {
			values = append(values, item.Slug)
		}
		return values
	}
	if items, err := provider.ReadDirectory(t.Context(), root, content.Options{}); err != nil || !slices.Equal(slugs(items), []string{"go-late", "go-nested"}) {
		t.Fatal("default directory reading lost recursion, case-insensitive extensions, draft filtering or date order")
	}
	if items, err := provider.ReadDirectory(t.Context(), root, content.Options{IncludeDrafts: true}); err != nil || !slices.Equal(slugs(items), []string{"go-draft", "go-late", "go-nested"}) {
		t.Fatal("including drafts did not preserve the requested records")
	}
	nonrecursive := false
	config := New(Config{Recursive: &nonrecursive, Extensions: []string{".MD"}, SlugFromFilename: true, DraftField: "hidden", DateField: "recorded"})
	if items, err := config.ReadDirectory(t.Context(), root, content.Options{}); err != nil || !slices.Equal(slugs(items), []string{"go-draft", "go-late"}) {
		t.Fatal("directory overrides did not replace the defaults")
	}
	custom, err := config.Parse(content.Source{Path: "GO-CUSTOM.MD", Text: "---\nslug: ignored\nrecorded: 2026-12-07\nhidden: true\n---"}, content.Options{})
	if err != nil || !custom.Draft || custom.Date != "2026-12-07T00:00:00.000Z" || custom.Slug != "go-custom" {
		t.Fatal("custom configured wire fields were ignored")
	}
	write("go-same-slug.md", "---\nslug: go-draft\n---")
	if _, err := provider.ReadDirectory(t.Context(), root, content.Options{}); err == nil || !strings.Contains(err.Error(), "already used") {
		t.Fatal("a hidden draft did not participate in slug validation")
	}
	if err := os.Remove(filepath.Join(root, "go-same-slug.md")); err != nil {
		t.Fatal(err)
	}
	outside := filepath.Join(t.TempDir(), "go-outside.md")
	if err := os.WriteFile(outside, []byte("Outside root"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(outside, filepath.Join(root, "go-linked.md")); err != nil {
		t.Fatal(err)
	}
	if _, err := provider.ReadDirectory(t.Context(), root, content.Options{}); err == nil {
		t.Fatal("directory traversal followed a link outside the explicitly opened root")
	}
}
