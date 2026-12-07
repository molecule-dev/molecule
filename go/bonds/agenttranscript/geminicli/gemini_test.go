package geminicli

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"

	"github.com/molecule-dev/molecule/go/core/agenttranscript"
)

func fixture(t *testing.T, name string) string {
	t.Helper()
	path := filepath.Join("..", "..", "..", "..", "packages", "api", "bonds", "agent-transcript", "gemini-cli", "src", "__tests__", "fixtures", name)
	text, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	return string(text)
}

func TestGeminiSessionRecordContracts(t *testing.T) {
	reader := Reader{}
	want := []string{
		"Create notes.md with a heading and one sentence about logs.",
		"I will create `notes.md` now.",
		"Rename the heading to Field notes.",
		"Done — the heading is now \"Field notes\".",
	}
	for _, name := range []string{"session-2026-09-29T10-00-a1b2c3d4.jsonl", "session-legacy.json"} {
		t.Run(name, func(t *testing.T) {
			input := agenttranscript.Input{Text: fixture(t, name), FileName: name}
			got, err := reader.Read(input)
			if err != nil || !reader.Detect(input) || got.Format != "gemini-cli" || got.Harness != "Gemini CLI" || len(got.Turns) != 4 {
				t.Fatalf("Gemini transcript lost format or turns: %v", err)
			}
			for i, turn := range got.Turns {
				role := agenttranscript.User
				if i%2 == 1 {
					role = agenttranscript.Assistant
				}
				if turn.Role != role || turn.Text != want[i] {
					t.Fatalf("synthetic or rewound content changed the session at turn %d", i)
				}
			}
			if strings.HasSuffix(name, ".jsonl") && (got.Model != "gemini-3-pro" || got.StartedAt != "2026-09-29T10:00:00.000Z" ||
				got.Turns[0].Timestamp != "2026-09-29T10:00:05.000Z" || got.Turns[1].Model != got.Model || !reflect.DeepEqual(got.Turns[1].Files, []agenttranscript.FileWrite{
				{Path: "/home/user/demo/notes.md", Kind: agenttranscript.Create, Text: "# Notes\n\nLogs show what happened first.", Complete: true},
			})) {
				t.Fatal("JSONL log lost model metadata, timestamp, or successful file creation")
			}
			if !reflect.DeepEqual(got.Turns[3].Files, []agenttranscript.FileWrite{
				{Path: "/home/user/demo/notes.md", Kind: agenttranscript.Edit, Text: "# Field notes", Complete: true},
			}) {
				t.Fatal("successful replacement did not produce source content")
			}
		})
	}
}

func TestGeminiChatCheckpoints(t *testing.T) {
	reader := Reader{}
	for _, name := range []string{"checkpoint-notes.json", "checkpoint-notes-wrapped.json"} {
		input := agenttranscript.Input{Text: fixture(t, name), FileName: name}
		got, err := reader.Read(input)
		if err != nil || !reader.Detect(input) || got.Model != "" || got.StartedAt != "" || len(got.Turns) != 2 ||
			got.Turns[0].Role != agenttranscript.User || got.Turns[0].Text != "Create notes.md with a heading and one sentence about logs." ||
			got.Turns[1].Role != agenttranscript.Assistant || got.Turns[1].Text != "I will create `notes.md` now.\n\nCreated the file." ||
			!reflect.DeepEqual(got.Turns[1].Files, []agenttranscript.FileWrite{
				{Path: "/home/user/demo/notes.md", Kind: agenttranscript.Create, Text: "# Notes\n\nLogs show what happened first.", Complete: true},
			}) {
			t.Fatalf("checkpoint did not fold the completed round trip or suppress injected context: %v", err)
		}
	}
}

func TestGeminiDetectionAndPartialRecords(t *testing.T) {
	reader := Reader{}
	for _, text := range []string{
		"# Codex conversation\n\n## User\n\nhi", `{"type":"user","message":{"role":"user","content":"hi"}}`,
		`[{"role":"user","content":"hi"},{"role":"assistant","content":"yo"}]`,
		`[{"role":"user","parts":[{"text":"hi"}]}]`, "hello",
	} {
		input := agenttranscript.Input{Text: text, FileName: "go-fixture.json"}
		_, err := reader.Read(input)
		if reader.Detect(input) || !errors.Is(err, agenttranscript.ErrUnrecognized) || !strings.Contains(err.Error(), input.FileName) {
			t.Fatal("Gemini reader accepted a foreign transcript shape")
		}
	}
	input := agenttranscript.Input{Text: strings.Join([]string{
		`{"sessionId":"go-session","projectHash":"go-project"}`,
		`{"id":"go-discarded","type":"user","content":"discarded"}`,
		`{"$rewindTo":"go-unknown"}`,
		`{"id":"go-old","type":"gemini","content":"checkpoint replaced this reply"}`,
		`{"$set":{"startTime":"go-timestamp","messages":[{"id":"go-keep","type":"gemini","content":"Done","toolCalls":{"bad":true}}]}}`,
		`{"id":"cut-off"`,
	}, "\n")}
	got, err := reader.Read(input)
	if err != nil || len(got.Turns) != 1 || got.StartedAt != "go-timestamp" ||
		got.Turns[0].Role != agenttranscript.Assistant || got.Turns[0].Text != "Done" || len(got.Turns[0].Files) != 0 {
		t.Fatal("malformed tool data or an incomplete log line dropped valid assistant prose")
	}
	for raw, want := range map[string]string{
		`"plain"`: "plain", `{"text":"one"}`: "one",
		`[{"text":"a"},{"text":"hidden","thought":true},"b"]`: "ab",
	} {
		if got := partText(json.RawMessage(raw)); got != want {
			t.Fatal("part extraction changed shape-specific text")
		}
	}
}
