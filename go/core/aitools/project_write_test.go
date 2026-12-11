package aitools

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
)

func TestProjectOptInWritesAndSafeExcerpts(t *testing.T) {
	directory := t.TempDir()
	readonly, err := OpenProject(directory, ProjectOptions{})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = readonly.Close() })
	for _, tool := range readonly.Tools() {
		if tool.Schema.Name == "write_file" || tool.Schema.Name == "edit_file" {
			t.Fatal("read-only project exposed a mutation tool")
		}
	}
	if _, err := readonly.Write(t.Context(), WriteOptions{Path: "go-private.txt", Content: "go-text"}); !errors.Is(err, ErrUnavailable) {
		t.Fatalf("write without application authorization was accepted: %v", err)
	}
	private := "go-private-first\ngo-private-second"
	project, err := OpenProject(directory, ProjectOptions{AllowWrites: true, Secrets: []string{private}})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = project.Close() })
	catalog := NewCatalog(CatalogOptions{Available: project.Tools, InitialNames: []string{"write_file", "edit_file"}})
	write := WriteOptions{Path: "go-nested/go-note.txt", Content: "go-start\n" + private + "\ngo-end"}
	raw, err := json.Marshal(write)
	if err != nil {
		t.Fatal(err)
	}
	written, err := catalog.Call(t.Context(), "write_file", raw)
	if err != nil {
		t.Fatal(err)
	}
	result, ok := written.(WriteResult)
	if !ok || !result.OK || result.TotalLines != 4 || result.Diff.Type != "created" || result.Diff.Added != 4 ||
		result.Excerpt != "1: go-start\n2: [REDACTED]\n3: [REDACTED]\n4: go-end" {
		t.Fatalf("write result did not preserve numbering or redaction: %+v", written)
	}
	assertProjectFile(t, directory, write.Path, write.Content)
	for _, invalid := range []string{"../go-outside.txt", ".env", ".git/go-file"} {
		if _, err := project.Write(t.Context(), WriteOptions{Path: invalid, Content: "go-scope-fixture"}); !errors.Is(err, ErrScope) {
			t.Fatalf("path %q was not confined to the approved project files: %v", invalid, err)
		}
	}
	outside := t.TempDir()
	if err := os.Symlink(outside, filepath.Join(directory, "go-link")); err != nil {
		t.Fatal(err)
	}
	if _, err := project.Write(t.Context(), WriteOptions{Path: "go-link/out.txt", Content: "go-scope-fixture"}); !errors.Is(err, ErrScope) {
		t.Fatalf("write followed a symbolic link: %v", err)
	}
	if entries, err := os.ReadDir(outside); err != nil || len(entries) != 0 {
		t.Fatal("write touched files outside the project")
	}
}

func TestProjectEditIsAtomicBoundedAndSyntaxChecked(t *testing.T) {
	directory := t.TempDir()
	project, err := OpenProject(directory, ProjectOptions{AllowWrites: true})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = project.Close() })
	const name = "go-package.go"
	const initial = "package main\n\nvar value = \"go-previous\"\nvar extra = \"go-default\"\n"
	if _, err = project.Write(t.Context(), WriteOptions{Path: name, Content: initial}); err != nil {
		t.Fatal(err)
	}
	replacement := func(old, updated string) Replacement { return Replacement{Old: &old, New: &updated} }
	newValue := replacement(`"go-previous"`, `"go-this-synthetic-replacement-was-applied"`)
	if _, err = project.Edit(t.Context(), EditOptions{Path: name, Replacements: []Replacement{newValue, replacement("go-missing", "go-new")}}); !errors.Is(err, ErrInput) {
		t.Fatalf("invalid batch applied despite a missing replacement: %v", err)
	}
	assertProjectFile(t, directory, name, initial)
	if _, err = project.Edit(t.Context(), EditOptions{Path: name, Replacement: newValue, Replacements: []Replacement{newValue}}); !errors.Is(err, ErrInput) {
		t.Fatal("ambiguous top-level and batch forms were accepted")
	}
	if _, err = project.Edit(t.Context(), EditOptions{Path: name, Replacement: replacement(`"go-previous"`, "($")}); !errors.Is(err, ErrFileSyntax) {
		t.Fatalf("syntax-breaking edit was not rejected: %v", err)
	}
	assertProjectFile(t, directory, name, initial)
	edit := EditOptions{Path: name, Replacements: []Replacement{newValue, replacement(`var extra="go-default"`, `var extra = "go-option"`)}}
	result, err := project.Edit(t.Context(), edit)
	if err != nil || result.ReplacementsApplied != 2 || result.Diff.Type != "modified" ||
		result.Diff.LineChanges != (LineChanges{Added: 2, Removed: 2}) ||
		!strings.Contains(result.Excerpt, "3: var value") || !strings.Contains(result.Excerpt, "4: var extra") {
		t.Fatalf("edit did not preserve final lines and diffs: %+v, %v", result, err)
	}
	retry, err := project.Edit(t.Context(), EditOptions{Path: name, Replacement: newValue})
	if err != nil || retry.AlreadyApplied != 1 || retry.ReplacementsApplied != 0 {
		t.Fatalf("replaying a distinctive completed edit was not idempotent: %+v, %v", retry, err)
	}
	if _, err = project.Edit(t.Context(), EditOptions{Path: name, Replacement: replacement("go-option", "[REDACTED]")}); !errors.Is(err, ErrInput) {
		t.Fatal("edit inserted an unapproved redaction placeholder")
	}
	canceled, cancel := context.WithCancel(t.Context())
	cancel()
	if _, err := project.Write(canceled, WriteOptions{Path: "go-canceled", Content: "go-input"}); !errors.Is(err, context.Canceled) {
		t.Fatal("canceled request created a file")
	}
	large := replacement("x", strings.Repeat("x", 1024))
	large.ReplaceAll = true
	if _, _, _, err := replaceText(strings.Repeat("x", maxReadSize/1024+1), large); !errors.Is(err, ErrInput) {
		t.Fatal("replacement expansion exceeded the file limit")
	}
	if _, _, _, err := replaceText("go   ambiguous\ngo  ambiguous", replacement("go ambiguous", "go-replacement")); !errors.Is(err, ErrInput) {
		t.Fatal("ambiguous whitespace-normalized match was applied")
	}
}

func TestProjectEditBoundaryNewlineSkipsAndAllowsSafeBoundaries(t *testing.T) {
	directory := t.TempDir()
	project, err := OpenProject(directory, ProjectOptions{AllowWrites: true})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = project.Close() })
	replacement := func(old, updated string) Replacement { return Replacement{Old: &old, New: &updated} }

	const path = "notes.txt"
	const initial = "alpha\nbeta\n\ngamma\n"
	if _, err := project.Write(t.Context(), WriteOptions{Path: path, Content: initial}); err != nil {
		t.Fatal(err)
	}

	// Removing trailing newline before non-newline text ("beta") is skipped with SkippedNote,
	// while other replacements in the same batch still apply.
	res, err := project.Edit(t.Context(), EditOptions{
		Path: path,
		Replacements: []Replacement{
			replacement("alpha\n", "alpha"),
			replacement("gamma", "delta"),
		},
	})
	if err != nil || res.ReplacementsApplied != 1 || !strings.Contains(res.SkippedNote, "replacement 1 was skipped") {
		t.Fatalf("boundary-newline join was not skipped cleanly: res=%+v err=%v", res, err)
	}
	assertProjectFile(t, directory, path, "alpha\nbeta\n\ndelta\n")

	// Adding trailing newline in the middle of a line is skipped and reports Note == SkippedNote when unchanged.
	splitRes, err := project.Edit(t.Context(), EditOptions{
		Path:        path,
		Replacement: replacement("bet", "bet\n"),
	})
	if err != nil || splitRes.ReplacementsApplied != 0 || splitRes.Diff.Type != "unchanged" ||
		!strings.Contains(splitRes.SkippedNote, "plus a trailing newline") || splitRes.Note != splitRes.SkippedNote {
		t.Fatalf("boundary-newline split did not leave file unchanged with SkippedNote: %+v %v", splitRes, err)
	}
	assertProjectFile(t, directory, path, "alpha\nbeta\n\ndelta\n")

	// Removing trailing newline before a blank line (after == '\n') is allowed.
	blankRes, err := project.Edit(t.Context(), EditOptions{
		Path:        path,
		Replacement: replacement("beta\n", "beta"),
	})
	if err != nil || blankRes.ReplacementsApplied != 1 || blankRes.SkippedNote != "" {
		t.Fatalf("boundary-newline edit before blank line was wrongly skipped: %+v %v", blankRes, err)
	}
	assertProjectFile(t, directory, path, "alpha\nbeta\ndelta\n")

	// Removing trailing newline at EOF is allowed.
	eofRes, err := project.Edit(t.Context(), EditOptions{
		Path:        path,
		Replacement: replacement("delta\n", "delta"),
	})
	if err != nil || eofRes.ReplacementsApplied != 1 || eofRes.SkippedNote != "" {
		t.Fatalf("boundary-newline edit at EOF was wrongly skipped: %+v %v", eofRes, err)
	}
	assertProjectFile(t, directory, path, "alpha\nbeta\ndelta")
}

func TestEditExcerptUsesUTF16AndNamesOmittedRanges(t *testing.T) {
	if got, changed := changedSpan("go 🌍first", "go 🌍next"); !changed || got.start != 5 {
		t.Fatalf("incorrect UTF-16 replacement start: %+v", got)
	}
	spans := addChangeSpan(nil, "aaa bbb ccc", "aaa bbb ZZZ")
	spans = addChangeSpan(spans, "aaa bbb ZZZ", "LONGER bbb ZZZ")
	if !slices.Equal(spans, []charSpan{{0, 6}, {11, 14}}) {
		t.Fatalf("earlier change kept its old coordinates: %+v", spans)
	}
	var lines []string
	for number := 1; number <= 500; number++ {
		lines = append(lines, fmt.Sprintf("go-line-%03d", number))
	}
	content := strings.Join(lines, "\n")
	from := strings.Index(content, "go-line-100")
	to := strings.Index(content, "go-line-400") + len("go-line-400")
	excerpt := renderEditExcerpt(content, []charSpan{{from, to}})
	if rows := strings.Split(excerpt, "\n"); len(rows) != editExcerptMaxLines+1 ||
		rows[0] != "97: go-line-097" || rows[len(rows)-1] != "403: go-line-403" ||
		!strings.Contains(excerpt, "… (lines 127-373 not shown)") {
		t.Fatal("excerpt did not retain useful head, tail and omitted line numbers")
	}
	if output := renderSmallFile(strings.Repeat("x", 239) + "🌍"); !strings.Contains(output, "… (+2 chars)") {
		t.Fatal("elision did not preserve a valid scalar and wire length")
	}
}

func assertProjectFile(t *testing.T, root, name, expected string) {
	t.Helper()
	actual, err := os.ReadFile(filepath.Join(root, name))
	if err != nil || string(actual) != expected {
		t.Fatalf("project file %q did not contain the requested edit: %v", name, err)
	}
}
