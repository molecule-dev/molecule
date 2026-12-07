package autodetect

import (
	"errors"
	"slices"
	"strings"
	"testing"

	"github.com/molecule-dev/molecule/go/bonds/agenttranscript/aider"
	"github.com/molecule-dev/molecule/go/bonds/agenttranscript/cursor"
	"github.com/molecule-dev/molecule/go/bonds/agenttranscript/markdownchat"
	"github.com/molecule-dev/molecule/go/bonds/agenttranscript/moleculeide"
	"github.com/molecule-dev/molecule/go/core/agenttranscript"
	"github.com/molecule-dev/molecule/go/infrastructure/bond"
)

func TestMarkdownChatFormats(t *testing.T) {
	reader := markdownchat.Reader{}
	for _, fixture := range []string{
		"## User\r\nGo prompt\r\n---\r\n## Assistant\r\nGo reply\r\n~~~\r\n## User\r\n~~~\r\n## Assistant\r\nGo continuation",
		"**Human:** Go prompt\n---\n**Model:** Go reply\n~~~\n**User:**\n~~~\n**Assistant:** Go continuation",
		"User: Go prompt\n---\nBot: Go reply\n~~~\nUser:\n~~~\nAssistant: Go continuation",
	} {
		input := agenttranscript.Input{Text: fixture}
		value, err := reader.Read(input)
		if err != nil || !reader.Detect(input) || len(value.Turns) != 2 || value.Turns[0].Text != "Go prompt" || value.Turns[0].Role != agenttranscript.User ||
			value.Turns[1].Role != agenttranscript.Assistant || !strings.HasSuffix(value.Turns[1].Text, "\n\nGo continuation") || !strings.Contains(value.Turns[1].Text, "User") {
			t.Fatal("Markdown speaker format, quotation or multiline merging failed")
		}
	}
	for _, fixture := range []string{"## User\nGo independent prose", "User: Go prompt\n**Assistant:** Go answer", "~~~\nUser: test\nAssistant: inside\n~~~"} {
		if reader.Detect(agenttranscript.Input{Text: fixture}) {
			t.Fatal("ambiguous Markdown was incorrectly identified as a transcript")
		}
	}
}

func TestMoleculeConversationReader(t *testing.T) {
	const fixture = `{"projectId":"go-project","createdAt":"2026-12-07T21:00:00Z","messages":[
	{"role":"system","content":"go-card"},
	{"role":"user","content":" Write a go fixture "},
	{"role":"assistant","content":"Go start","model":"go-small","toolCalls":[{"name":"write_file","input":{"path":"go-main.md","content":"Go synthetic notes"}}]},
	{"role":"user","content":"[auto-continue] go-platform"},
	{"role":"user","content":"go-hidden","hidden":true},
	{"role":"assistant","content":"Go end","model":"go-small","toolCalls":[{"name":"edit_file","input":{"path":"go-main.md","replacements":[{"new_string":"Go edit"}]}},{"name":"write_file","input":{"path":"go-elided.md","content":"[elided 88 chars; the file is on disk]"}}]}
	]}`
	reader := moleculeide.Reader{}
	input := agenttranscript.Input{Text: fixture}
	value, err := reader.Read(input)
	if err != nil || !reader.Detect(input) || value.Format != "molecule-ide" || value.Model != "go-small" || value.StartedAt != "2026-12-07T21:00:00Z" || len(value.Turns) != 2 ||
		value.Turns[0].Text != "Write a go fixture" || value.Turns[1].Text != "Go start\n\nGo end" || len(value.Turns[1].Files) != 3 {
		t.Fatal("Molecule transcript lost its model, timing or turn boundaries")
	}
	files := value.Turns[1].Files
	if files[0].Kind != agenttranscript.Create || !files[0].Complete || files[1].Text != "Go edit" || files[2].Complete || files[2].Text != "" {
		t.Fatal("IDE tool-call parsing did not distinguish full writes, edits and elided file contents")
	}
	if reader.Detect(agenttranscript.Input{Text: `[{"role":"user","content":"plain JSON"}]`}) {
		t.Fatal("generic chat JSON was mistaken for a Molecule IDE transcript")
	}
}

func TestAiderHistoryReader(t *testing.T) {
	fixture := strings.Join([]string{
		"garbage to ignore", "# aider chat started at 2026-12-07 18:03:05", "> Main model: go-first with diff edit format  ",
		"#### Add a note  ", "#### and keep it brief  ", "Go intro", "`go-new.md`", "```md", "<<<<<<< SEARCH", "=======", "Go content", ">>>>>>> REPLACE", "```",
		"> Applied edit to go-new.md  ", "#### /status  ", "No output was omitted from these prose blocks", "> Applied edit to go-missing.md  ",
		"# aider chat started at 2026-12-08 09:00:00", "> Model: go-second with whole edit format  ",
		"#### Add another go entry  ", "go-whole.md", "```", "Go whole file", "```", "> Applied edit to go-whole.md  ",
	}, "\n")
	reader := aider.Reader{}
	value, err := reader.Read(agenttranscript.Input{Text: fixture})
	if err != nil || value.StartedAt != "2026-12-07T18:03:05" || value.Model != "" || len(value.Turns) != 4 ||
		value.Turns[0].Text != "Add a note\nand keep it brief" || value.Turns[1].Model != "go-first" || value.Turns[3].Model != "go-second" || len(value.Turns[1].Files) != 2 || len(value.Turns[3].Files) != 1 {
		t.Fatal("Aider reader lost multi-session starts, model changes, commands or applied writes")
	}
	if file := value.Turns[1].Files[0]; file.Path != "go-new.md" || file.Kind != agenttranscript.Create || !file.Complete || file.Text != "Go content" {
		t.Fatal("Aider diff creation block did not preserve the new text")
	}
	if value.Turns[1].Files[1].Complete || value.Turns[3].Files[0].Text != "Go whole file" {
		t.Fatal("Aider completeness tracking or whole-file parsing failed")
	}
}

func TestTranscriptAutodetectComposition(t *testing.T) {
	registry := new(bond.Registry)
	composed := Default()
	if err := bond.Register[agenttranscript.Reader](registry, agenttranscript.Category, composed); err != nil {
		t.Fatal(err)
	}
	reader, ok := bond.Get[agenttranscript.Reader](registry, agenttranscript.Category)
	if !ok || reader.Format() != "autodetect" || !strings.Contains(reader.Label(), "Aider") {
		t.Fatal("transcript reader did not bind")
	}
	value, err := reader.Read(agenttranscript.Input{Text: "# aider chat started at 2026-12-07 10:00:00\nUser: go sample\nAssistant: go sample"})
	if err != nil || value.Format != "aider" {
		t.Fatal("generic Markdown preempted a positively recognized harness history")
	}
	if _, err := reader.Read(agenttranscript.Input{Text: "go invalid transcript"}); !errors.Is(err, agenttranscript.ErrUnrecognized) {
		t.Fatal("autodetect guessed an unsupported source format")
	}
}

func TestTranscriptAutodetectHarnessOrder(t *testing.T) {
	want := []string{"claude-code", "codex", "molecule-ide", "gemini-cli", "cline", "opencode", "pi", "copilot-chat", "cursor", "aider"}
	harnesses := HarnessReaders()
	var formats []string
	for _, reader := range harnesses {
		formats = append(formats, reader.Format())
	}
	if !slices.Equal(want, formats) {
		t.Fatalf("unexpected harness detection order: %v", formats)
	}
	harnesses[0] = markdownchat.Reader{}
	if HarnessReaders()[0].Format() != "claude-code" {
		t.Fatal("changing one caller's harness list mutated the defaults")
	}
	generic := agenttranscript.Input{Text: "## User\nGo question\n\n## Assistant\nGo reply"}
	if New(HarnessReaders()...).Detect(generic) {
		t.Fatal("the harness-only reader accepted generic Markdown")
	}
	value, err := Default().Read(generic)
	if err != nil || value.Format != "markdown-chat" {
		t.Fatal("standard reader did not fall back to generic Markdown")
	}
	codex := agenttranscript.Input{Text: "# Codex conversation\n\n## User\nGo question\n\n## Assistant\nGo reply"}
	value, err = Default().Read(codex)
	if err != nil || value.Format != "codex" {
		t.Fatal("generic Markdown preempted the Codex harness")
	}
}

func TestCursorChatExport(t *testing.T) {
	const fixture = "# Go plan\r\n_Exported on 2026/12/7 at GMT+2 23:00:00 from Cursor (2.3.41)_\r\n\r\n---\r\n\r\n**User**\r\n\r\nGo prompt.\r\n\r\n---\r\n\r\n**Cursor**\r\n\r\nGo first.\r\n\r\n---\r\n\r\n**Cursor**\r\n\r\nGo continuation."
	input := agenttranscript.Input{Text: fixture}
	reader := cursor.Reader{}
	value, err := Default().Read(input)
	if err != nil || !reader.Detect(input) || value.Format != "cursor" || value.HarnessVersion != "2.3.41" || value.StartedAt != "" || len(value.Turns) != 2 ||
		value.Turns[0].Text != "Go prompt." || value.Turns[1].Text != "Go first.\n\nGo continuation." || len(value.Turns[1].Files) != 0 {
		t.Fatal("Cursor export lost version, turn separation or preserved prose")
	}
	if reader.Detect(agenttranscript.Input{Text: "# Go plan\n**User**\nGo generic chat"}) {
		t.Fatal("Cursor type detection accepted a generic chat without its export header")
	}
}
