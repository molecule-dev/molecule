package codex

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
	root := filepath.Join("..", "..", "..", "..", "packages", "api", "bonds", "agent-transcript", "codex", "src", "__tests__", "fixtures")
	body, err := os.ReadFile(filepath.Join(root, name))
	if err != nil {
		t.Fatal(err)
	}
	return string(body)
}

func TestCodexExportAndRollout(t *testing.T) {
	const msg = `Reply with a markdown heading "## Why logs first" and two short paragraphs, one with **bold** words, then a two-item bullet list. Then create a file notes.md containing "# Notes" and two sentences, then change "Notes" to "Field notes" in it.`
	const notes = "# Notes\n\nLogs show what happened before an issue appeared.\nReview them first to guide the investigation."
	reader := Reader{}
	var replies []string
	for _, name := range []string{"export-v0.156.1.md", "rollout-v0.156.1.jsonl"} {
		t.Run(name, func(t *testing.T) {
			input := agenttranscript.Input{Text: fixture(t, name), FileName: name}
			if !reader.Detect(input) {
				t.Fatal("Codex export not detected")
			}
			got, err := reader.Read(input)
			if err != nil || got.Format != "codex" || got.Harness != "Codex CLI" || len(got.Turns) != 2 {
				t.Fatalf("incorrect Codex session: %v", err)
			}
			user, assistant := got.Turns[0], got.Turns[1]
			if user.Role != agenttranscript.User || user.Text != msg || len(user.Files) != 0 || assistant.Role != agenttranscript.Assistant ||
				!strings.Contains(assistant.Text, "## Why logs first\n\n**Logs provide evidence**") ||
				!strings.Contains(assistant.Text, "- Review errors and timestamps.\n- Use the findings") {
				t.Fatal("Codex export lost speaker text or Markdown formatting")
			}
			replies = append(replies, assistant.Text)
			path := "/home/user/logs-demo/notes.md"
			if strings.HasSuffix(name, ".jsonl") {
				path = "notes.md"
				if got.HarnessVersion != "0.156.1" || got.Model != "gpt-6-astra" || assistant.Model != got.Model ||
					got.StartedAt != "2026-09-24T05:48:54.289Z" {
					t.Fatal("rollout lost session metadata")
				}
			} else if got.HarnessVersion != "" || got.Model != "" || got.StartedAt != "" {
				t.Fatal("Markdown invented source metadata")
			}
			want := []agenttranscript.FileWrite{
				{Path: path, Kind: agenttranscript.Create, Text: notes, Complete: true},
				{Path: path, Kind: agenttranscript.Edit, Text: "# Field notes", Complete: true},
			}
			if !reflect.DeepEqual(assistant.Files, want) {
				t.Fatal("source writes did not match the TypeScript fixture")
			}
		})
	}
	if len(replies) == 2 && replies[0] != replies[1] {
		t.Fatal("export and rollout disagree on assistant text")
	}
	for _, invalid := range []string{"# My notes\n\n## User\n\nhi", `{"type":"user","uuid":"a","message":{"role":"user","content":"hi"}}`, "hello"} {
		input := agenttranscript.Input{Text: invalid, FileName: "x.md"}
		_, err := reader.Read(input)
		if reader.Detect(input) || !errors.Is(err, agenttranscript.ErrUnrecognized) || !strings.Contains(err.Error(), "x.md") {
			t.Fatal("Codex reader claimed a foreign format")
		}
	}
}

func TestCodexPatchAndMixedModelTurns(t *testing.T) {
	patch := "*** Begin Patch\n*** Add File: a.md\n+one\n+two\n*** Update File: b.ts\n@@\n-old\n+new\n context\n*** Delete File: c.txt\n*** End Patch"
	arg, _ := json.Marshal(map[string]string{"input": patch})
	literal, _ := json.Marshal(patch)
	want := []agenttranscript.FileWrite{
		{Path: "a.md", Kind: agenttranscript.Create, Text: "one\ntwo", Complete: true},
		{Path: "b.ts", Kind: agenttranscript.Edit, Text: "new", Complete: true},
	}
	for _, input := range []string{patch, string(arg), "tools.apply_patch(" + string(literal) + ")"} {
		found := findPatches(input)
		if !reflect.DeepEqual(found, []string{patch}) || !reflect.DeepEqual(writesOfPatch(found[0]), want) {
			t.Fatal("patch lost writes or captured a deletion")
		}
	}
	text := strings.Join([]string{
		`{"type":"session_meta","timestamp":"go-fixture"}`,
		`{"type":"turn_context","payload":{"model":"go-model-1"}}`,
		`{"type":"response_item","payload":{"type":"message","role":"user","content":[{"type":"input_text","text":"<environment_context>hidden</environment_context>"},{"type":"input_text","text":" hello "}]}}`,
		`{"type":"response_item","payload":{"type":"message","role":"assistant","content":[{"type":"output_text","text":" earlier "}]}}`,
		`{"type":"response_item","payload":{"type":"message","role":"developer","content":[{"type":"input_text","text":"hidden"}]}}`,
		`{"type":"turn_context","payload":{"model":"go-model-2"}}`,
		`{"type":"response_item","payload":{"type":"message","role":"user","content":[{"type":"input_text","text":" follow up "}]}}`,
		`{"type":"response_item","payload":{"type":"message","role":"assistant","content":[{"type":"output_text","text":" later "}]}}`,
		`{"type":"response_item","payload":`,
	}, "\n")
	got, err := (Reader{}).Read(agenttranscript.Input{Text: text})
	if err != nil || got.Model != "" || len(got.Turns) != 4 || got.StartedAt != "go-fixture" ||
		got.Turns[0].Text != "hello" || got.Turns[1].Model != "go-model-1" ||
		got.Turns[2].Text != "follow up" || got.Turns[3].Model != "go-model-2" {
		t.Fatal("torn records, injected text, or model transitions changed the session")
	}

	mdMixed := strings.Join([]string{
		"# Codex conversation",
		"",
		"## User",
		"",
		"Explain roles.",
		"",
		"## Assistant (gpt-6.2-sol)",
		"",
		"## User (account owner)",
		"",
		"Account owners manage billing.",
		"",
		"## Assistant",
		"",
		"Untagged follow-up.",
	}, "\n")
	parsed, err := (Reader{}).Read(agenttranscript.Input{Text: mdMixed})
	if err != nil || parsed.Model != "" || len(parsed.Turns) != 3 ||
		!strings.Contains(parsed.Turns[1].Text, "## User (account owner)") ||
		parsed.Turns[1].Model != "gpt-6.2-sol" || parsed.Turns[2].Model != "" {
		t.Fatalf("unexpected markdown attribution parity result: %+v err=%v", parsed, err)
	}
}
