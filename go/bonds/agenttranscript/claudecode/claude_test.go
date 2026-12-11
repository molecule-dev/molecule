package claudecode

import (
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/molecule-dev/molecule/go/core/agenttranscript"
)

func fixture(t *testing.T, name string) string {
	t.Helper()
	root := filepath.Join("..", "..", "..", "..", "packages", "api", "bonds", "agent-transcript", "claude-code", "src", "__tests__", "fixtures")
	raw, err := os.ReadFile(filepath.Join(root, name))
	if err != nil {
		t.Fatal(err)
	}
	return string(raw)
}

func TestClaudeCodeTerminalExport(t *testing.T) {
	const prompt = `Reply with a markdown heading "## Why logs first", then two short paragraphs about reading logs before code, one with bold words, then a bullet list of two items. Do not use any tools.`
	reader := Reader{}
	export := fixture(t, "export-v2.1.281.txt")
	for _, text := range []string{
		export,
		strings.Replace(export, "❯ Now use", "  Made 1 scratchpad edit +1 (ctrl+o to expand)\n\n❯ Now use", 1),
		strings.NewReplacer("❯", ">", "●", "⏺", "\n", "\r\n").Replace(export),
	} {
		input := agenttranscript.Input{Text: text}
		got, err := reader.Read(input)
		if err != nil || !reader.Detect(input) || got.Format != "claude-code" || got.Harness != "Claude Code" ||
			got.HarnessVersion != "2.1.281" || got.Model != "Haiku 4.5" || len(got.Turns) != 4 {
			t.Fatalf("Claude Code footer, metadata or wrapped turns did not match: %v", err)
		}
		if got.Turns[0].Role != agenttranscript.User || got.Turns[0].Text != prompt ||
			got.Turns[2].Role != agenttranscript.User || !strings.HasPrefix(got.Turns[2].Text, "Now use the Write tool") ||
			!strings.HasSuffix(got.Turns[2].Text, `change "Notes" to "Field notes". Then say: written`) {
			t.Fatal("terminal wrapping or collapsed activity changed the user's typed turns")
		}
		reply := strings.Split(got.Turns[1].Text, "\n\n")
		if len(reply) != 4 || reply[0] != "Why logs first" || strings.Contains(reply[1], "\n") ||
			!strings.HasPrefix(reply[1], "When debugging, logs are your most direct window into what the code actually did.") ||
			!strings.HasSuffix(reply[1], "logs tell you what did happen.") || len(strings.Split(reply[3], "\n")) != 2 {
			t.Fatal("terminal paragraphs or list markers were lost")
		}
		last := got.Turns[3]
		if last.Text != "written" || len(last.Files) != 2 || !last.Files[0].Complete || !last.Files[1].Complete ||
			last.Files[0].Path != "notes.md" || last.Files[0].Kind != agenttranscript.Create ||
			last.Files[0].Text != "# Notes\n\nThis is the first sentence of my notes. This is the second sentence of my notes." ||
			last.Files[1].Path != "notes.md" || last.Files[1].Kind != agenttranscript.Edit || last.Files[1].Text != "# Field notes" {
			t.Fatal("terminal file output or diff rows did not normalize to source text")
		}
	}
	file := writeFrom("Write", "go-notes.md", []string{"    1 # Header", "    … +5 lines"})
	if file == nil || file.Complete || file.Text != "# Header" {
		t.Fatal("a truncated terminal write was marked complete")
	}
}

func TestClaudeCodeSessionLog(t *testing.T) {
	reader := Reader{}
	text := fixture(t, "session-v2.1.281.jsonl") +
		`{"type":"user","isSidechain":true,"uuid":"go-side","message":{"role":"user","content":"subagent task"}}` + "\n" +
		`{"type":"assistant","mess`
	input := agenttranscript.Input{Text: text, FileName: "go-session.jsonl"}
	got, err := reader.Read(input)
	if err != nil || !reader.Detect(input) || got.HarnessVersion != "2.1.281" || got.Model != "claude-haiku-4-5-20251001" ||
		!strings.HasPrefix(got.StartedAt, "2026-09-24T") || len(got.Turns) != 4 {
		t.Fatalf("Claude Code log metadata or active turn count differed: %v", err)
	}
	for i, turn := range got.Turns {
		want := agenttranscript.User
		if i%2 == 1 {
			want = agenttranscript.Assistant
		}
		if turn.Role != want || strings.Contains(turn.Text, "command-name") || strings.Contains(turn.Text, "local-command") ||
			strings.Contains(turn.Text, "Conversation exported") || strings.Contains(turn.Text, "subagent task") {
			t.Fatalf("log exposed harness metadata at turn %d", i)
		}
	}
	if !strings.Contains(got.Turns[0].Text, "## Why logs first") || !strings.HasPrefix(got.Turns[1].Text, "## Why logs first") ||
		!strings.Contains(got.Turns[1].Text, "**") || got.Turns[1].Model != got.Model {
		t.Fatal("log lost the original Markdown or model metadata")
	}
	last := got.Turns[3]
	if last.Text != "written" || len(last.Files) != 2 || last.Files[0].Kind != agenttranscript.Create || !last.Files[0].Complete ||
		!strings.HasSuffix(last.Files[0].Path, "/notes.md") || !strings.Contains(last.Files[0].Text, "# Notes") ||
		last.Files[1].Kind != agenttranscript.Edit || !strings.Contains(last.Files[1].Text, "Field notes") {
		t.Fatal("file tool records did not produce typed writes")
	}
	for _, invalid := range []string{
		"# Codex conversation\n\n## User\n\nhi", `{"messages":[{"role":"user","content":"hi"}]}`, "Human: hi\n\nAssistant: hello", "notes",
	} {
		input := agenttranscript.Input{Text: invalid, FileName: "go-notes.txt"}
		_, err := reader.Read(input)
		if reader.Detect(input) || !errors.Is(err, agenttranscript.ErrUnrecognized) || !strings.Contains(err.Error(), input.FileName) {
			t.Fatal("Claude Code accepted an unrelated format")
		}
	}
}
