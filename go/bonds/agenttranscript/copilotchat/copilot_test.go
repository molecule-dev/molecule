package copilotchat

import (
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/core/agenttranscript"
)

func fixture(t *testing.T, name string) string {
	t.Helper()
	root := filepath.Join("..", "..", "..", "..", "packages", "api", "bonds", "agent-transcript", "copilot-chat", "src", "__tests__", "fixtures")
	data, err := os.ReadFile(filepath.Join(root, name))
	if err != nil {
		t.Fatal(err)
	}
	return string(data)
}

func TestCopilotChatExportContract(t *testing.T) {
	reader := Reader{}
	input := agenttranscript.Input{Text: fixture(t, "chat.json")}
	got, err := reader.Read(input)
	if err != nil || !reader.Detect(input) || got.Format != "copilot-chat" || got.Harness != "GitHub Copilot Chat" ||
		got.Model != "copilot/gpt-5.3" || got.StartedAt != time.UnixMilli(1790582400000).UTC().Format("2006-01-02T15:04:05.000Z") ||
		len(got.Turns) != 4 {
		t.Fatalf("unexpected VS Code Chat metadata or turn count: %v", err)
	}
	want := []string{
		"Add a greet function to #file:app.ts that says hello.",
		"I added `greet` to `app.ts`.\n\n```ts\nexport function greet(name: string): string {\n  return `Hello, ${name}`\n}\n```",
		"Explain what it returns.",
		"It returns a greeting string.",
	}
	for i, turn := range got.Turns {
		role := agenttranscript.User
		if i%2 == 1 {
			role = agenttranscript.Assistant
		}
		if turn.Role != role || turn.Text != want[i] {
			t.Fatalf("typed or Markdown content changed at turn %d", i)
		}
	}
	files := got.Turns[1].Files
	if len(files) != 1 || files[0].Path != "/home/user/demo/src/app.ts" || files[0].Kind != agenttranscript.Edit ||
		files[0].Text != "export function greet(name: string): string {\n  return `Hello, ${name}`\n}\n" || !files[0].Complete {
		t.Fatal("grouped VS Code text edits did not yield source file attribution")
	}
	other := agenttranscript.Input{Text: fixture(t, "other-participant.json")}
	session, err := reader.Read(other)
	if err != nil || !reader.Detect(other) || session.Harness != "VS Code Chat (Workspace Helper)" {
		t.Fatalf("other VS Code participant was not recognized: %v", err)
	}
}

func TestCopilotChatDetectionAndSystemContinuation(t *testing.T) {
	reader := Reader{}
	for _, foreign := range []string{
		`{"requests":[]}`, `{"info":{"id":"x","time":{"created":1}},"messages":[]}`,
		`{"responderUsername":"GitHub Copilot","requests":[{"message":"x","response":true}]}`, "other",
	} {
		input := agenttranscript.Input{Text: foreign, FileName: "go-example.json"}
		_, err := reader.Read(input)
		if !errors.Is(err, agenttranscript.ErrUnrecognized) || !strings.Contains(err.Error(), input.FileName) || reader.Detect(input) {
			t.Fatal("VS Code reader accepted an unrelated export")
		}
	}
	input := agenttranscript.Input{Text: `{"responderUsername":"GitHub Copilot","requests":[
		{"message":"real question","timestamp":0,"modelId":"go-first","response":[{"value":"first part"}]},
		{"message":{"text":"hidden"},"hiddenFromTranscript":true,"response":[{"value":"also hidden"}]},
		{"message":{"text":"system"},"isSystemInitiated":true,"modelId":"go-ignored","response":[{"value":"continuation"}]},
		{"message":"new question","modelId":"go-second","response":[{"value":"new response"}]}
	]}`}
	got, err := reader.Read(input)
	if err != nil || len(got.Turns) != 4 || got.Model != "" || got.StartedAt != "1970-01-01T00:00:00.000Z" ||
		got.Turns[1].Text != "first part\n\ncontinuation" || got.Turns[1].Model != "go-first" ||
		got.Turns[2].Text != "new question" || got.Turns[3].Model != "go-second" {
		t.Fatal("hidden and system-initiated requests changed public turns or model attribution")
	}
}
