package pi

import (
	"errors"
	"os"
	"path/filepath"
	"reflect"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/core/agenttranscript"
)

func fixture(t *testing.T, name string) string {
	t.Helper()
	path := filepath.Join("..", "..", "..", "..", "packages", "api", "bonds", "agent-transcript", "pi", "src", "__tests__", "fixtures", name)
	text, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	return string(text)
}

func TestPiActiveSessionBranch(t *testing.T) {
	const first = "Create notes.md with a heading and one line about logs."
	const response = "Creating `notes.md`.\n\nDone \u2028 created it."
	reader := Reader{}
	text := fixture(t, "session-v1.0.0.jsonl")
	input := agenttranscript.Input{Text: text}
	got, err := reader.Read(input)
	if err != nil || !reader.Detect(input) || got.Format != "pi" || got.Harness != "Pi" || got.HarnessVersion != "" ||
		got.Model != "claude-sonnet-5-5" || got.StartedAt != "2026-10-03T10:15:34.739Z" || len(got.Turns) != 4 {
		t.Fatalf("Pi session metadata or active branch changed: %v", err)
	}
	want := []string{first, response, "Rename the heading to Field notes and add a changelog line.", "Renaming.\n\nRenamed it and added the changelog line."}
	for i, turn := range got.Turns {
		role := agenttranscript.User
		if i%2 == 1 {
			role = agenttranscript.Assistant
		}
		if turn.Role != role || turn.Text != want[i] {
			t.Fatalf("unexpected Pi turn %d", i)
		}
	}
	if got.Turns[0].Timestamp != "2026-10-03T10:16:00.000Z" || got.Turns[1].Model != got.Model {
		t.Fatal("active branch lost its entry timestamp or model")
	}
	if !reflect.DeepEqual(got.Turns[1].Files, []agenttranscript.FileWrite{
		{Path: "notes.md", Kind: agenttranscript.Create, Text: "# Notes\n\nLogs show what happened first.", Complete: true},
	}) || !reflect.DeepEqual(got.Turns[3].Files, []agenttranscript.FileWrite{
		{Path: "notes.md", Kind: agenttranscript.Edit, Text: "# Field notes", Complete: true},
		{Path: "notes.md", Kind: agenttranscript.Edit, Text: "first, then why.", Complete: true},
		{Path: "CHANGELOG.md", Kind: agenttranscript.Edit, Text: "# Changelog\n\n- Renamed the heading.", Complete: true},
		{Path: "README.md", Kind: agenttranscript.Edit, Text: "b", Complete: true},
		{Path: "LEGACY.md", Kind: agenttranscript.Edit, Text: "y", Complete: true},
	}) {
		t.Fatal("Pi session lost edits or attributed failed writes")
	}
	lines := strings.Split(strings.TrimSpace(text), "\n")
	index := slices.IndexFunc(lines, func(line string) bool { return strings.Contains(line, `"id":"b0000003"`) })
	if index < 0 {
		t.Fatal("Pi fixture lost the alternate branch")
	}
	alternate := lines[index]
	lines = append(slices.Delete(lines, index, index+1), alternate)
	alt, err := reader.Read(agenttranscript.Input{Text: strings.Join(lines, "\n") + "\n{\"type\":"})
	if err != nil || len(alt.Turns) != 4 || alt.Turns[0].Text != first || alt.Turns[1].Text != response ||
		alt.Turns[2].Text != "Delete it instead." || alt.Turns[3].Text != "" || !reflect.DeepEqual(alt.Turns[3].Files, []agenttranscript.FileWrite{
		{Path: "notes.md", Kind: agenttranscript.Create, Complete: true},
	}) {
		t.Fatalf("last valid entry did not select the alternate branch: %v", err)
	}
}

func TestPiJSONModeAndDetection(t *testing.T) {
	reader := Reader{}
	input := agenttranscript.Input{Text: fixture(t, "pi-mode-json.jsonl"), FileName: "go-events.jsonl"}
	got, err := reader.Read(input)
	if err != nil || !reader.Detect(input) || len(got.Turns) != 2 || got.Turns[0].Role != agenttranscript.User ||
		got.Turns[0].Text != "Fix the failing test." || got.Turns[1].Role != agenttranscript.Assistant ||
		got.Turns[1].Text != "Fixing the test.\n\nDone \u2028 the sum now adds." ||
		got.Turns[0].Timestamp != time.UnixMilli(1791022599000).UTC().Format("2006-01-02T15:04:05.000Z") ||
		!reflect.DeepEqual(got.Turns[1].Files, []agenttranscript.FileWrite{
			{Path: "src/math.ts", Kind: agenttranscript.Edit, Text: "a + b", Complete: true},
		}) {
		t.Fatalf("completed stream did not preserve successful edit and text: %v", err)
	}
	for _, text := range []string{
		`{"type":"session_meta","payload":{}}`, `{"type":"session","id":"x"}`,
		`{"type":"session","version":9,"id":"x","cwd":"/"}`, `{"type":"session","version":null,"id":"x","cwd":"/"}`,
		`{"parentUuid":null,"type":"user","message":{}}`, "hello",
	} {
		input := agenttranscript.Input{Text: text, FileName: "go-fixture.jsonl"}
		_, err := reader.Read(input)
		if reader.Detect(input) || !errors.Is(err, agenttranscript.ErrUnrecognized) || !strings.Contains(err.Error(), input.FileName) {
			t.Fatal("Pi reader accepted a foreign session header")
		}
	}
}
