package opencode

import (
	"errors"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/agenttranscript/internal/patch"
	"github.com/molecule-dev/molecule/go/core/agenttranscript"
)

func TestOpenCodeSessionContract(t *testing.T) {
	fixture := filepath.Join("..", "..", "..", "..", "packages", "api", "bonds", "agent-transcript", "opencode", "src", "__tests__", "fixtures", "opencode-export.json")
	text, err := os.ReadFile(fixture)
	if err != nil {
		t.Fatal(err)
	}
	reader := Reader{}
	input := agenttranscript.Input{Text: string(text), FileName: "go-opencode.json"}
	if !reader.Detect(input) {
		t.Fatal("OpenCode export was not recognized")
	}
	got, err := reader.Read(input)
	if err != nil || got.Format != "opencode" || got.Harness != "OpenCode" || got.HarnessVersion != "1.14.2" ||
		got.Model != "claude-sonnet-4-5" || got.StartedAt != time.UnixMilli(1790582400000).UTC().Format("2006-01-02T15:04:05.000Z") {
		t.Fatalf("OpenCode metadata was lost: %v", err)
	}
	want := []struct {
		role  agenttranscript.Role
		prose string
	}{
		{agenttranscript.User, "Create @notes.md with a heading and one sentence about logs."},
		{agenttranscript.Assistant, "Creating `notes.md` now.\n\nDone."},
		{agenttranscript.User, "Rename the heading to Field notes, and add a changelog."},
		{agenttranscript.Assistant, "Renamed it and added CHANGELOG.md."},
	}
	if len(got.Turns) != len(want) {
		t.Fatalf("OpenCode transcript has %d turns", len(got.Turns))
	}
	for i, turn := range got.Turns {
		if turn.Role != want[i].role || turn.Text != want[i].prose || turn.Role == agenttranscript.User && len(turn.Files) > 0 {
			t.Fatalf("unexpected normalized turn %d", i)
		}
	}
	if got.Turns[1].Model != got.Model || !reflect.DeepEqual(got.Turns[1].Files, []agenttranscript.FileWrite{
		{Path: "/home/user/demo/notes.md", Kind: agenttranscript.Create, Text: "# Notes\n\nLogs show what happened first.", Complete: true},
	}) || !reflect.DeepEqual(got.Turns[3].Files, []agenttranscript.FileWrite{
		{Path: "/home/user/demo/notes.md", Kind: agenttranscript.Edit, Text: "# Field notes", Complete: true},
		{Path: "CHANGELOG.md", Kind: agenttranscript.Create, Text: "# Changelog\n\n- Renamed the notes heading.", Complete: true},
	}) {
		t.Fatal("completed write, edit or patch was lost, or a failed write was accepted")
	}
}

func TestOpenCodeDetectionAndPatches(t *testing.T) {
	reader := Reader{}
	for _, text := range []string{
		`{"info":{"id":"x"},"messages":[]}`,
		`{"sessionId":"a","projectHash":"b","messages":[]}`,
		`[{"ts":1,"type":"say","say":"task","text":"hi"}]`,
		`{"info":{"id":"x","time":{"created":1}},"messages":[null]}`,
		"hello",
	} {
		input := agenttranscript.Input{Text: text, FileName: "go-fixture.json"}
		_, err := reader.Read(input)
		if reader.Detect(input) || !errors.Is(err, agenttranscript.ErrUnrecognized) || !strings.Contains(err.Error(), input.FileName) {
			t.Fatal("OpenCode accepted an unrelated export")
		}
	}
	got := patch.FileWrites("*** Begin Patch\r\n*** Update File: a.md\r\n@@\r\n-old\r\n+new\r\n*** End Patch", patch.OpenCode)
	want := []agenttranscript.FileWrite{{Path: "a.md", Kind: agenttranscript.Edit, Text: "new", Complete: true}}
	if !reflect.DeepEqual(got, want) {
		t.Fatal("OpenCode patch did not normalize CRLF and retain its added lines")
	}
}
