package aitools

import (
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/molecule-dev/molecule/go/core/ai"
)

func TestDeferredCatalogRechecksCurrentPermission(t *testing.T) {
	var ran atomic.Int32
	var allowed atomic.Bool
	allowed.Store(true)
	tool := func(name string) Tool {
		return Tool{Schema: ai.Tool{Name: name, Description: "Project fixture tool.", Schema: json.RawMessage(`{"type":"object"}`)},
			Run: func(context.Context, json.RawMessage) (any, error) { return ran.Add(1), nil }}
	}
	var durable []string
	catalog := NewCatalog(CatalogOptions{InitialNames: []string{"go-base"}, LoadedNames: []string{"go-later", "go-later"},
		Available: func() []Tool {
			result := []Tool{tool("go-base"), tool(loaderName)}
			if allowed.Load() {
				result = append(result, tool("go-new"), tool("go-later"))
			}
			return result
		}, OnLoad: func(names []string) { durable = names }})
	schemaNames := func() []string {
		return slices.Collect(func(yield func(string) bool) {
			for _, schema := range catalog.Select() {
				if !yield(schema.Name) {
					return
				}
			}
		})
	}
	if got := schemaNames(); !slices.Equal(got, []string{"go-base", loaderName, "go-later"}) {
		t.Fatalf("unexpected initial catalog order: %v", got)
	}
	if _, err := catalog.Call(t.Context(), "go-new", json.RawMessage(`{}`)); !errors.Is(err, ErrUnavailable) {
		t.Fatal("an undiscovered schema executed")
	}
	if _, err := catalog.Call(t.Context(), loaderName, json.RawMessage(`{"names":["go-new","go-forbidden"]}`)); !errors.Is(err, ErrUnavailable) ||
		len(durable) != 0 || ran.Load() != 0 {
		t.Fatal("a mixed authorized and unauthorized request partially changed the catalog")
	}
	result, err := catalog.Call(t.Context(), loaderName, json.RawMessage(`{"names":["go-new","go-new"]}`))
	if err != nil || !slices.Equal(result.(Loaded).Names, []string{"go-new"}) || !slices.Equal(durable, []string{"go-later", "go-new"}) || ran.Load() != 0 {
		t.Fatal("loading should expose each schema once without executing it")
	}
	if got := schemaNames(); !slices.Equal(got, []string{"go-base", loaderName, "go-later", "go-new"}) {
		t.Fatalf("unexpected deferred catalog order: %v", got)
	}
	if _, err := catalog.Call(t.Context(), "go-new", json.RawMessage(`{}`)); err != nil || ran.Load() != 1 {
		t.Fatalf("an available discovered tool did not execute: %v", err)
	}
	allowed.Store(false)
	if got := schemaNames(); !slices.Equal(got, []string{"go-base", loaderName}) {
		t.Fatalf("previously loaded schemas bypassed the current authorization state: %v", got)
	}
	if _, err := catalog.Call(t.Context(), "go-new", json.RawMessage(`{}`)); !errors.Is(err, ErrUnavailable) || ran.Load() != 1 {
		t.Fatal("a revoked tool executed")
	}
}

func TestProjectToolsBoundAndRedactInspection(t *testing.T) {
	directory := t.TempDir()
	external := t.TempDir()
	secret, private := rand.Text(), rand.Text()
	for path, content := range map[string]string{
		"src/go-example.go": "first fixture line\nmatch go-fixture\nlast fixture line\nAPI_KEY=" + secret + "\n",
		"src/go-note.txt":   "match go-text fixture",
		"src/go-key.txt":    "start\n-----BEGIN PRIVATE KEY-----\n" + private + "\n-----END PRIVATE KEY-----\nend",
		"src/go-large.md":   strings.Repeat("go-safe-file-line\n", 5000),
		".env":              "EXAMPLE=" + private,
		".git/go-data":      private,
		"node_modules/go":   private,
	} {
		file := filepath.Join(directory, filepath.FromSlash(path))
		if err := os.MkdirAll(filepath.Dir(file), 0700); err != nil {
			t.Fatal("could not create project fixture directories")
		}
		if err := os.WriteFile(file, []byte(content), 0600); err != nil {
			t.Fatal("could not write project fixtures")
		}
	}
	if err := os.WriteFile(filepath.Join(external, "go-outside.go"), []byte(private), 0600); err != nil {
		t.Fatal("could not create outside fixture")
	}
	for link, target := range map[string]string{"go-env-link": ".env", "go-outside-link": external} {
		if err := os.Symlink(target, filepath.Join(directory, link)); err != nil {
			t.Fatal("could not create path fixture")
		}
	}
	project, err := OpenProject(directory, ProjectOptions{Secrets: []string{secret}})
	if err != nil {
		t.Fatal(err)
	}
	defer project.Close()
	for _, raw := range []string{".env", "go-env-link", "go-outside-link/go-outside.go", "../go-outside.go", filepath.Join(external, "go-outside.go")} {
		if _, err := project.Text(t.Context(), raw, 0, 0); err == nil {
			t.Fatal("a private or out-of-scope file was exposed")
		}
	}
	projectEntries, err := project.List(t.Context(), "/")
	if err != nil || len(projectEntries.Entries) != 1 || projectEntries.Entries[0] != (DirectoryEntry{"src", "directory"}) {
		t.Fatalf("unexpected project listing: %v", err)
	}
	if one, err := project.Text(t.Context(), filepath.Join(directory, "src", "go-example.go"), -1, 1); err != nil ||
		one.Offset != 4 || one.TotalLines != 4 || one.Content != "API_KEY=[REDACTED]" {
		t.Fatal("negative offsets or assignment redaction failed")
	}
	if line, err := project.Text(t.Context(), "src/go-key.txt", 3, 1); err != nil || line.Content != "[REDACTED]" || line.TotalLines != 5 {
		t.Fatal("a ranged read exposed key material or changed line numbers")
	}
	if batch, err := project.Read(t.Context(), ReadOptions{Paths: []string{"src/go-example.go", "src/go-large.md", ".env"}}); err != nil {
		t.Fatal(err)
	} else if raw, _ := json.Marshal(batch); strings.Contains(string(raw), secret) || strings.Contains(string(raw), private) ||
		!strings.Contains(string(raw), "select a smaller range") || !strings.Contains(string(raw), ErrScope.Error()) {
		t.Fatal("a bounded batch response returned secret values or a partial oversized file")
	}
	paths, err := project.Find(t.Context(), "", "src/**/*.{go,txt}")
	if err != nil || !slices.Equal(paths.Files, []string{"src/go-example.go", "src/go-key.txt", "src/go-note.txt"}) {
		t.Fatalf("recursive brace glob did not match the intended files: %v", err)
	}
	matches, err := project.Search(t.Context(), SearchOptions{Pattern: "match go-fixture", Include: "*.go", Context: 1})
	if err != nil || len(matches.Matches) != 3 || matches.Matches[0].Match || !matches.Matches[1].Match ||
		matches.Matches[1].Line != 2 || matches.Matches[2].Match {
		t.Fatalf("context-aware search returned the wrong lines: %v", err)
	}
	for _, hidden := range []string{secret, private} {
		if result, err := project.Search(t.Context(), SearchOptions{Pattern: hidden}); err != nil || len(result.Matches) != 0 {
			t.Fatal("search results revealed a masked secret")
		}
	}
	toolCatalog := NewCatalog(CatalogOptions{InitialNames: []string{"read_file"}, Available: project.Tools})
	if _, err := toolCatalog.Call(t.Context(), "read_file", json.RawMessage(`{"path":"src/go-example.go","unknown":true}`)); !errors.Is(err, ErrInput) {
		t.Fatalf("invalid JSON arguments returned %v", err)
	}
}
