// Package geminicli reads Gemini CLI session logs, JSON exports and checkpoints.
package geminicli

import (
	"encoding/json"
	"fmt"
	"strings"

	"github.com/molecule-dev/molecule/go/core/agenttranscript"
)

type Reader struct{}

func (Reader) Format() string { return "gemini-cli" }
func (Reader) Label() string  { return "Gemini CLI" }

type content struct {
	Role  string            `json:"role"`
	Parts []json.RawMessage `json:"parts"`
}

func checkpoint(data []byte) []content {
	var entries []content
	if json.Unmarshal(data, &entries) != nil {
		var wrapped struct {
			History []content `json:"history"`
		}
		if json.Unmarshal(data, &wrapped) != nil {
			return nil
		}
		entries = wrapped.History
	}
	model := false
	for _, item := range entries {
		if (item.Role != "user" && item.Role != "model") || item.Parts == nil {
			return nil
		}
		model = model || item.Role == "model"
	}
	if !model {
		return nil
	}
	return entries
}

func (Reader) Detect(input agenttranscript.Input) bool {
	text := strings.TrimSpace(input.Text)
	raw := []byte(text)
	if json.Valid(raw) {
		if checkpoint(raw) != nil {
			return true
		}
		var record record
		return json.Unmarshal(raw, &record) == nil && record.isHeader() && record.Messages != nil
	}
	head, _, _ := strings.Cut(text, "\n")
	var first record
	return json.Unmarshal([]byte(head), &first) == nil && first.isHeader()
}

func (r Reader) Read(input agenttranscript.Input) (agenttranscript.Session, error) {
	text := strings.TrimSpace(input.Text)
	raw := []byte(text)
	session := agenttranscript.Session{Format: r.Format(), Harness: r.Label(), Turns: []agenttranscript.Turn{}}
	var found bool
	if json.Valid(raw) {
		if history := checkpoint(raw); history != nil {
			session.Turns = turnsOfCheckpoint(history)
			found = true
		} else {
			var whole record
			if json.Unmarshal(raw, &whole) == nil && whole.isHeader() && whole.Messages != nil {
				session.StartedAt, session.Turns = whole.StartedAt, turnsOfRecords(whole.Messages)
				found = true
			}
		}
	} else {
		head, _, _ := strings.Cut(text, "\n")
		var first record
		if json.Unmarshal([]byte(head), &first) == nil && first.isHeader() {
			startedAt, records := replayLog(text)
			session.StartedAt, session.Turns = startedAt, turnsOfRecords(records)
			found = true
		}
	}
	if !found {
		if input.FileName != "" {
			return agenttranscript.Session{}, fmt.Errorf("%w: expected a Gemini CLI transcript (%s)", agenttranscript.ErrUnrecognized, input.FileName)
		}
		return agenttranscript.Session{}, fmt.Errorf("%w: expected a Gemini CLI session or checkpoint", agenttranscript.ErrUnrecognized)
	}
	for _, turn := range session.Turns {
		if turn.Model != "" {
			if session.Model != "" && session.Model != turn.Model {
				session.Model = ""
				break
			}
			session.Model = turn.Model
		}
	}
	return session, nil
}

func injected(text string) bool {
	return strings.HasPrefix(text, "/") || strings.HasPrefix(text, "?") ||
		strings.HasPrefix(text, "<session_context>") || strings.HasPrefix(text, "<hook_context>")
}

func newTurn(role agenttranscript.Role, text, timestamp, model string) agenttranscript.Turn {
	return agenttranscript.Turn{Role: role, Text: text, Timestamp: timestamp, Model: model, Files: []agenttranscript.FileWrite{}}
}

func appendText(turn *agenttranscript.Turn, text string) {
	if text != "" {
		if turn.Text != "" {
			turn.Text += "\n\n"
		}
		turn.Text += text
	}
}

func turnsOfCheckpoint(history []content) []agenttranscript.Turn {
	turns := []agenttranscript.Turn{}
	current := -1
	skipReply := false
	for _, content := range history {
		var prose strings.Builder
		var calls []call
		for _, raw := range content.Parts {
			text, tool := readPart(raw)
			prose.WriteString(text)
			if tool != nil {
				calls = append(calls, *tool)
			}
		}
		text := strings.TrimSpace(prose.String())
		if content.Role == "user" {
			if injected(text) {
				skipReply = true
				continue
			}
			skipReply = false
			if text != "" {
				turns = append(turns, newTurn(agenttranscript.User, text, "", ""))
				current = -1
			}
			continue
		}
		if skipReply && len(calls) == 0 {
			skipReply = false
			continue
		}
		skipReply = false
		if current < 0 {
			current = len(turns)
			turns = append(turns, newTurn(agenttranscript.Assistant, "", "", ""))
		}
		assistant := &turns[current]
		appendText(assistant, text)
		for _, call := range calls {
			if write := call.write(); write != nil {
				assistant.Files = append(assistant.Files, *write)
			}
		}
	}
	return turns
}
