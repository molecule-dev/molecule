package claudecode

import (
	"encoding/json"
	"regexp"
	"strings"

	"github.com/molecule-dev/molecule/go/core/agenttranscript"
)

type block struct {
	Type  string  `json:"type"`
	Text  *string `json:"text"`
	Name  string  `json:"name"`
	Input struct {
		FilePath  *string `json:"file_path"`
		Path      string  `json:"path"`
		Content   *string `json:"content"`
		NewString *string `json:"new_string"`
		Edits     []struct {
			NewString *string `json:"new_string"`
		} `json:"edits"`
	} `json:"input"`
}

type logRecord struct {
	Type      agenttranscript.Role `json:"type"`
	Sidechain bool                 `json:"isSidechain"`
	Meta      bool                 `json:"isMeta"`
	Session   string               `json:"sessionId"`
	UUID      string               `json:"uuid"`
	Timestamp string               `json:"timestamp"`
	Version   string               `json:"version"`
	Message   *struct {
		Model   string          `json:"model"`
		Content json.RawMessage `json:"content"`
	} `json:"message"`
}

func isConversation(role agenttranscript.Role) bool {
	return role == agenttranscript.User || role == agenttranscript.Assistant
}

func looksLikeLog(text string) bool {
	seen := 0
	for raw := range strings.SplitSeq(text, "\n") {
		line := strings.TrimSpace(raw)
		if line == "" {
			continue
		}
		var record logRecord
		if !strings.HasPrefix(line, "{") || json.Unmarshal([]byte(line), &record) != nil {
			return false
		}
		if isConversation(record.Type) && record.Message != nil && (record.Session != "" || record.UUID != "") {
			return true
		}
		seen++
		if seen > 20 {
			return false
		}
	}
	return false
}

func (b block) writes() []agenttranscript.FileWrite {
	path := b.Input.Path
	if b.Input.FilePath != nil {
		path = *b.Input.FilePath
	}
	if path == "" {
		return nil
	}
	makeWrite := func(kind agenttranscript.WriteKind, text string) agenttranscript.FileWrite {
		return agenttranscript.FileWrite{Path: path, Kind: kind, Text: text, Complete: true}
	}
	switch {
	case b.Name == "Write" && b.Input.Content != nil:
		return []agenttranscript.FileWrite{makeWrite(agenttranscript.Create, *b.Input.Content)}
	case b.Name == "Edit" && b.Input.NewString != nil:
		return []agenttranscript.FileWrite{makeWrite(agenttranscript.Edit, *b.Input.NewString)}
	case b.Name == "MultiEdit":
		var out []agenttranscript.FileWrite
		for _, edit := range b.Input.Edits {
			if edit.NewString != nil {
				out = append(out, makeWrite(agenttranscript.Edit, *edit.NewString))
			}
		}
		return out
	default:
		return nil
	}
}

var injected = regexp.MustCompile(`^\s*<(command-name|command-message|command-args|local-command-stdout|local-command-stderr|local-command-caveat|system-reminder|bash-input|bash-stdout|bash-stderr)>`)

func (r logRecord) blocks() []block {
	if r.Message == nil || len(r.Message.Content) == 0 {
		return nil
	}
	var content []block
	if json.Unmarshal(r.Message.Content, &content) == nil {
		return content
	}
	var text string
	if json.Unmarshal(r.Message.Content, &text) == nil {
		return []block{{Type: "text", Text: &text}}
	}
	return nil
}

func readLog(text string, session *agenttranscript.Session) {
	models := make(map[string]struct{})
	current := -1
	for line := range strings.SplitSeq(text, "\n") {
		var record logRecord
		if json.Unmarshal([]byte(line), &record) != nil || !isConversation(record.Type) || record.Sidechain || record.Meta {
			continue
		}
		if session.HarnessVersion == "" {
			session.HarnessVersion = record.Version
		}
		if session.StartedAt == "" {
			session.StartedAt = record.Timestamp
		}
		blocks := record.blocks()
		if record.Type == agenttranscript.User {
			var typed []string
			for _, block := range blocks {
				if block.Type == "text" && block.Text != nil && !injected.MatchString(*block.Text) {
					typed = append(typed, *block.Text)
				}
			}
			if len(typed) > 0 {
				session.Turns = append(session.Turns, newTurn(agenttranscript.User, strings.TrimSpace(strings.Join(typed, "\n\n")), record.Timestamp, ""))
				current = -1
			}
			continue
		}
		if current < 0 {
			current = len(session.Turns)
			session.Turns = append(session.Turns, newTurn(agenttranscript.Assistant, "", record.Timestamp, ""))
		}
		turn := &session.Turns[current]
		if record.Message != nil && record.Message.Model != "" && !strings.HasPrefix(record.Message.Model, "<") {
			model := record.Message.Model
			models[model] = struct{}{}
			if turn.Model == "" {
				turn.Model = model
			}
		}
		for _, block := range blocks {
			switch {
			case block.Type == "text" && block.Text != nil:
				appendText(turn, strings.TrimSpace(*block.Text))
			case block.Type == "tool_use":
				turn.Files = append(turn.Files, block.writes()...)
			}
		}
	}
	if len(models) == 1 {
		for model := range models {
			session.Model = model
		}
	}
}
