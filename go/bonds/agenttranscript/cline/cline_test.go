package cline

import (
	"errors"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/core/agenttranscript"
)

func fixture(t *testing.T, name string) string {
	t.Helper()
	path := filepath.Join("..", "..", "..", "..", "packages", "api", "bonds", "agent-transcript", "cline", "src", "__tests__", "fixtures", name)
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	return string(raw)
}

func TestClineAndRooUIMessageContracts(t *testing.T) {
	reader := Reader{}
	for _, name := range []string{"cline-ui_messages.json", "roo-ui_messages.json"} {
		t.Run(name, func(t *testing.T) {
			input := agenttranscript.Input{Text: fixture(t, name), FileName: name}
			got, err := reader.Read(input)
			if err != nil || !reader.Detect(input) || got.Format != "cline" || got.Model != "" || len(got.Turns) != 4 {
				t.Fatalf("UI transcript did not normalize as expected: %v", err)
			}
			for i, turn := range got.Turns {
				role := agenttranscript.User
				if i%2 == 1 {
					role = agenttranscript.Assistant
				}
				if turn.Role != role {
					t.Fatalf("role mismatch at turn %d", i)
				}
			}
			if strings.HasPrefix(name, "cline") {
				if got.Harness != "Cline" || got.StartedAt != time.UnixMilli(1790582401500).UTC().Format("2006-01-02T15:04:05.000Z") {
					t.Fatal("Cline task metadata changed")
				}
				want := []string{
					"Create notes.md with a heading and one sentence about logs.",
					"I will create the notes file.\n\nShould the heading say \"Field notes\" instead?",
					"Yes, rename it.",
					"Created notes.md and renamed its heading to \"Field notes\".",
				}
				for i, turn := range got.Turns {
					if turn.Text != want[i] {
						t.Fatalf("Cline task prose changed at turn %d", i)
					}
				}
				assertFile(t, got.Turns[1], agenttranscript.FileWrite{
					Path: "notes.md", Kind: agenttranscript.Create, Text: "# Notes\n\nLogs show what happened first.", Complete: true,
				})
				assertFile(t, got.Turns[3], agenttranscript.FileWrite{Path: "notes.md", Kind: agenttranscript.Edit, Text: "# Field notes", Complete: true})
			} else {
				if got.Harness != "Roo Code" || got.Turns[0].Text != "Add a greeting function to app.ts." {
					t.Fatal("Roo Code first text did not become the task")
				}
				assertFile(t, got.Turns[1], agenttranscript.FileWrite{
					Path: "src/app.ts", Kind: agenttranscript.Edit, Text: "export function greet(name: string): string {\n  return `Hello, ${name}`\n}", Complete: true,
				})
				assertFile(t, got.Turns[3], agenttranscript.FileWrite{Path: "src/app.ts", Kind: agenttranscript.Edit})
			}
		})
	}
}

func assertFile(t *testing.T, turn agenttranscript.Turn, want agenttranscript.FileWrite) {
	t.Helper()
	if len(turn.Files) != 1 || turn.Files[0] != want {
		t.Fatal("a duplicate, incomplete or misattributed write changed the turn")
	}
}

func TestClineDetectionAndReplacementFormats(t *testing.T) {
	reader := Reader{}
	for _, text := range []string{
		`[{"role":"user","content":[{"type":"text","text":"<task>hi</task>"}]}]`, "[]", "# Codex conversation\n\n## User\n\nhi", "hello",
	} {
		input := agenttranscript.Input{Text: text, FileName: "go-fixture.json"}
		_, err := reader.Read(input)
		if reader.Detect(input) || !errors.Is(err, agenttranscript.ErrUnrecognized) || !strings.Contains(err.Error(), input.FileName) {
			t.Fatal("Cline reader accepted a foreign or raw provider format")
		}
	}
	patch := "*** Begin Patch\n*** Add File: a.md\n+# A\n+text\n*** Update File: b.md\n@@\n-old\n+new\n*** End Patch"
	want := []replacement{{Text: "# A\ntext", Kind: agenttranscript.Create}, {Text: "new", Kind: agenttranscript.Edit}}
	if got := replacementsOf(patch); !reflect.DeepEqual(got, want) {
		t.Fatal("patch replacement lost file creation or edit distinction")
	}
	diff := "<<<<<<< SEARCH\r\n:start_line:1\r\n-------\r\n   \r\n=======\r\n  new line\r\n>>>>>>> REPLACE\r\n"
	want = []replacement{{Text: "  new line", Kind: agenttranscript.Create}}
	if got := replacementsOf(diff); !reflect.DeepEqual(got, want) {
		t.Fatal("Roo create could not distinguish metadata or preserve replacement indentation")
	}
}
