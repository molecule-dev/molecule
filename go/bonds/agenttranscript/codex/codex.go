// Package codex reads exported Codex CLI conversations and rollout logs.
package codex

import (
	"fmt"
	"strings"

	"github.com/molecule-dev/molecule/go/core/agenttranscript"
)

type Reader struct{}

func (Reader) Format() string { return "codex" }
func (Reader) Label() string  { return "Codex CLI" }

func (Reader) Detect(input agenttranscript.Input) bool {
	return looksLikeRollout(input.Text) || looksLikeMarkdown(input.Text)
}

func (r Reader) Read(input agenttranscript.Input) (agenttranscript.Session, error) {
	session := agenttranscript.Session{Format: r.Format(), Harness: r.Label(), Turns: []agenttranscript.Turn{}}
	switch {
	case looksLikeRollout(input.Text):
		readRollout(input.Text, &session)
	case looksLikeMarkdown(input.Text):
		readMarkdown(input.Text, &session)
	default:
		if input.FileName != "" {
			return agenttranscript.Session{}, fmt.Errorf("%w: expected Codex CLI transcript (%s)", agenttranscript.ErrUnrecognized, input.FileName)
		}
		return agenttranscript.Session{}, fmt.Errorf("%w: expected a Codex rollout or Markdown export", agenttranscript.ErrUnrecognized)
	}
	return session, nil
}

func firstLine(text string) string {
	for line := range strings.SplitSeq(text, "\n") {
		if strings.TrimSpace(line) != "" {
			return line
		}
	}
	return ""
}

func newTurn(role agenttranscript.Role, text, timestamp, model string) agenttranscript.Turn {
	return agenttranscript.Turn{Role: role, Text: text, Timestamp: timestamp, Model: model, Files: []agenttranscript.FileWrite{}}
}

func appendText(target *string, text string) {
	if text == "" {
		return
	}
	if *target != "" {
		*target += "\n\n"
	}
	*target += text
}
