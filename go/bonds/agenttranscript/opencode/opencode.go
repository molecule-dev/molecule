// Package opencode reads OpenCode JSON session exports.
package opencode

import (
	"encoding/json"
	"fmt"
	"slices"
	"strings"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/agenttranscript/internal/patch"
	"github.com/molecule-dev/molecule/go/core/agenttranscript"
)

type Reader struct{}

func (Reader) Format() string { return "opencode" }
func (Reader) Label() string  { return "OpenCode" }

type times struct {
	Created *float64 `json:"created"`
}

func (t times) iso() string {
	if t.Created == nil || *t.Created < -8640000000000000 || *t.Created > 8640000000000000 {
		return ""
	}
	return time.UnixMilli(int64(*t.Created)).UTC().Format("2006-01-02T15:04:05.000Z")
}

type toolPart struct {
	Type      string `json:"type"`
	Text      string `json:"text"`
	Synthetic bool   `json:"synthetic"`
	Ignored   bool   `json:"ignored"`
	Tool      string `json:"tool"`
	State     struct {
		Status string `json:"status"`
		Input  struct {
			Path      string  `json:"filePath"`
			Content   *string `json:"content"`
			NewString *string `json:"newString"`
			PatchText *string `json:"patchText"`
		} `json:"input"`
	} `json:"state"`
}

func (p toolPart) writes() []agenttranscript.FileWrite {
	if p.Type != "tool" || p.State.Status != "completed" {
		return nil
	}
	input := p.State.Input
	switch {
	case p.Tool == "write" && input.Path != "" && input.Content != nil:
		return []agenttranscript.FileWrite{{Path: input.Path, Kind: agenttranscript.Create, Text: *input.Content, Complete: true}}
	case p.Tool == "edit" && input.Path != "" && input.NewString != nil:
		return []agenttranscript.FileWrite{{Path: input.Path, Kind: agenttranscript.Edit, Text: *input.NewString, Complete: true}}
	case p.Tool == "apply_patch" && input.PatchText != nil:
		return patch.FileWrites(*input.PatchText, patch.OpenCode)
	default:
		return nil
	}
}

type message struct {
	Info struct {
		Role  agenttranscript.Role `json:"role"`
		Time  times                `json:"time"`
		Model string               `json:"modelID"`
	} `json:"info"`
	Parts []toolPart `json:"parts"`
}

type export struct {
	Info struct {
		ID      *string `json:"id"`
		Version string  `json:"version"`
		Time    times   `json:"time"`
	} `json:"info"`
	Messages []message `json:"messages"`
}

func parse(text string) (export, bool) {
	var content export
	if json.Unmarshal([]byte(text), &content) != nil || content.Info.ID == nil || content.Info.Time.Created == nil || content.Messages == nil {
		return export{}, false
	}
	for _, msg := range content.Messages {
		if (msg.Info.Role != agenttranscript.User && msg.Info.Role != agenttranscript.Assistant) || msg.Parts == nil {
			return export{}, false
		}
	}
	return content, true
}

func (Reader) Detect(input agenttranscript.Input) bool {
	_, ok := parse(input.Text)
	return ok
}

func (r Reader) Read(input agenttranscript.Input) (agenttranscript.Session, error) {
	content, ok := parse(input.Text)
	if !ok {
		if input.FileName != "" {
			return agenttranscript.Session{}, fmt.Errorf("%w: expected an OpenCode export (%s)", agenttranscript.ErrUnrecognized, input.FileName)
		}
		return agenttranscript.Session{}, fmt.Errorf("%w: expected an OpenCode export", agenttranscript.ErrUnrecognized)
	}
	result := agenttranscript.Session{
		Format: r.Format(), Harness: r.Label(), HarnessVersion: content.Info.Version,
		StartedAt: content.Info.Time.iso(), Turns: []agenttranscript.Turn{},
	}
	current := -1
	for _, msg := range content.Messages {
		var blocks []string
		for _, part := range msg.Parts {
			if text := strings.TrimSpace(part.Text); part.Type == "text" && text != "" && !part.Synthetic && !part.Ignored {
				blocks = append(blocks, text)
			}
		}
		prose := strings.Join(blocks, "\n\n")
		if msg.Info.Role == agenttranscript.User {
			if prose != "" {
				result.Turns = append(result.Turns, agenttranscript.Turn{
					Role: agenttranscript.User, Text: prose, Timestamp: msg.Info.Time.iso(), Files: []agenttranscript.FileWrite{},
				})
				current = -1
			}
			continue
		}
		if current < 0 {
			current = len(result.Turns)
			result.Turns = append(result.Turns, agenttranscript.Turn{
				Role: agenttranscript.Assistant, Timestamp: msg.Info.Time.iso(), Model: msg.Info.Model, Files: []agenttranscript.FileWrite{},
			})
		}
		assistant := &result.Turns[current]
		if prose != "" {
			if assistant.Text != "" {
				assistant.Text += "\n\n"
			}
			assistant.Text += prose
		}
		for _, part := range msg.Parts {
			assistant.Files = append(assistant.Files, part.writes()...)
		}
	}
	result.Turns = slices.DeleteFunc(result.Turns, func(turn agenttranscript.Turn) bool {
		return turn.Role == agenttranscript.Assistant && turn.Text == "" && len(turn.Files) == 0
	})
	models := make(map[string]struct{})
	for _, turn := range result.Turns {
		if turn.Model != "" {
			models[turn.Model] = struct{}{}
		}
	}
	if len(models) == 1 {
		for model := range models {
			result.Model = model
		}
	}
	return result, nil
}
