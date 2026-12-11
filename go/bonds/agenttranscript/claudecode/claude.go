// Package claudecode reads Claude Code session logs and terminal text exports.
package claudecode

import (
	"fmt"
	"slices"

	"github.com/molecule-dev/molecule/go/core/agenttranscript"
)

type Reader struct{}

func (Reader) Format() string { return "claude-code" }
func (Reader) Label() string  { return "Claude Code" }

func (Reader) Detect(input agenttranscript.Input) bool {
	return looksLikeLog(input.Text) || looksLikeExport(input.Text)
}

func (r Reader) Read(input agenttranscript.Input) (agenttranscript.Session, error) {
	result := agenttranscript.Session{Format: r.Format(), Harness: r.Label(), Turns: []agenttranscript.Turn{}}
	switch {
	case looksLikeLog(input.Text):
		readLog(input.Text, &result)
	case looksLikeExport(input.Text):
		readExport(input.Text, &result)
	default:
		if input.FileName != "" {
			return agenttranscript.Session{}, fmt.Errorf("%w: expected a Claude Code transcript (%s)", agenttranscript.ErrUnrecognized, input.FileName)
		}
		return agenttranscript.Session{}, fmt.Errorf("%w: expected a Claude Code log or text export", agenttranscript.ErrUnrecognized)
	}
	result.Turns = slices.DeleteFunc(result.Turns, func(turn agenttranscript.Turn) bool {
		return turn.Role == agenttranscript.Assistant && turn.Text == "" && len(turn.Files) == 0
	})
	return result, nil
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
