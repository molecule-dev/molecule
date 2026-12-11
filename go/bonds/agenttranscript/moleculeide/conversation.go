// Package moleculeide reads exported Molecule IDE conversations.
package moleculeide

import (
	"encoding/json"
	"fmt"
	"regexp"
	"slices"
	"strings"

	"github.com/molecule-dev/molecule/go/core/agenttranscript"
)

type Reader struct{}

func (Reader) Format() string { return "molecule-ide" }
func (Reader) Label() string  { return "Molecule IDE" }

type toolCall struct {
	Name  string
	Input map[string]json.RawMessage
}
type message struct {
	Role             string
	Content          json.RawMessage
	Model, Timestamp string
	Hidden           bool
	Blocks           json.RawMessage
	ToolCalls        []toolCall
}

type stored struct {
	Messages  []message
	CreatedAt string
	ProjectID json.RawMessage
	AIContext json.RawMessage
}

var elided = regexp.MustCompile(`^\[elided \d+ chars; the file is on disk\]$`)

func parse(input string) (stored, bool) {
	input = strings.TrimSpace(input)
	var value stored
	var err error
	switch {
	case strings.HasPrefix(input, "["):
		err = json.Unmarshal([]byte(input), &value.Messages)
	case strings.HasPrefix(input, "{"):
		err = json.Unmarshal([]byte(input), &value)
	default:
		return value, false
	}
	if err != nil || len(value.Messages) == 0 {
		return stored{}, false
	}
	known := value.ProjectID != nil || value.AIContext != nil
	for _, entry := range value.Messages {
		if entry.Role == "" {
			return stored{}, false
		}
		if strings.HasPrefix(strings.TrimSpace(string(entry.Blocks)), "[") {
			known = true
		}
		for _, tool := range entry.ToolCalls {
			if tool.Name != "" && tool.Input != nil {
				known = true
			}
		}
	}
	return value, known
}

func (Reader) Detect(input agenttranscript.Input) bool { _, known := parse(input.Text); return known }

func stringValue(raw json.RawMessage) (string, bool) {
	if !strings.HasPrefix(strings.TrimSpace(string(raw)), `"`) {
		return "", false
	}
	var value string
	if err := json.Unmarshal(raw, &value); err != nil {
		return "", false
	}
	return value, true
}

func writes(tool toolCall) []agenttranscript.FileWrite {
	path, _ := stringValue(tool.Input["path"])
	if path == "" {
		return nil
	}
	switch tool.Name {
	case "write_file":
		body, ok := stringValue(tool.Input["content"])
		if !ok {
			return nil
		}
		complete := !elided.MatchString(body)
		if !complete {
			body = ""
		}
		return []agenttranscript.FileWrite{{Path: path, Kind: agenttranscript.Create, Text: body, Complete: complete}}
	case "edit_file":
		var replacements []map[string]json.RawMessage
		raw := tool.Input["replacements"]
		if strings.HasPrefix(strings.TrimSpace(string(raw)), "[") && json.Unmarshal(raw, &replacements) == nil {
			result := []agenttranscript.FileWrite{}
			for _, replacement := range replacements {
				if body, ok := stringValue(replacement["new_string"]); ok {
					result = append(result, agenttranscript.FileWrite{Path: path, Kind: agenttranscript.Edit, Text: body, Complete: true})
				}
			}
			return result
		}
		if body, ok := stringValue(tool.Input["new_string"]); ok {
			return []agenttranscript.FileWrite{{Path: path, Kind: agenttranscript.Edit, Text: body, Complete: true}}
		}
	}
	return nil
}

func (r Reader) Read(input agenttranscript.Input) (agenttranscript.Session, error) {
	value, ok := parse(input.Text)
	if !ok {
		return agenttranscript.Session{}, fmt.Errorf("%w: expected Molecule IDE conversation metadata", agenttranscript.ErrUnrecognized)
	}
	result := agenttranscript.Session{Format: r.Format(), Harness: r.Label(), StartedAt: value.CreatedAt, Turns: []agenttranscript.Turn{}}
	if result.StartedAt == "" {
		result.StartedAt = value.Messages[0].Timestamp
	}
	models := map[string]bool{}
	current := -1
	for _, entry := range value.Messages {
		content, _ := stringValue(entry.Content)
		content = strings.TrimSpace(content)
		switch entry.Role {
		case "user":
			if entry.Hidden || content == "" || strings.HasPrefix(content, "[auto-continue]") || strings.HasPrefix(content, "[project-context]") {
				continue
			}
			current = -1
			result.Turns = append(result.Turns, agenttranscript.Turn{Role: agenttranscript.User, Text: content, Timestamp: entry.Timestamp, Files: []agenttranscript.FileWrite{}})
		case "assistant":
			if current < 0 {
				current = len(result.Turns)
				result.Turns = append(result.Turns, agenttranscript.Turn{Role: agenttranscript.Assistant, Timestamp: entry.Timestamp, Files: []agenttranscript.FileWrite{}})
			}
			turn := &result.Turns[current]
			if entry.Model != "" {
				models[entry.Model] = true
				if turn.Model == "" {
					turn.Model = entry.Model
				}
			}
			if content != "" {
				if turn.Text != "" {
					turn.Text += "\n\n"
				}
				turn.Text += content
			}
			for _, tool := range entry.ToolCalls {
				turn.Files = append(turn.Files, writes(tool)...)
			}
		}
	}
	if len(models) == 1 {
		for model := range models {
			result.Model = model
		}
	}
	result.Turns = slices.DeleteFunc(result.Turns, func(turn agenttranscript.Turn) bool {
		return turn.Role == agenttranscript.Assistant && turn.Text == "" && len(turn.Files) == 0
	})
	return result, nil
}
