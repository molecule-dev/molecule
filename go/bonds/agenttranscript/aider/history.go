// Package aider reads Aider's append-only Markdown chat history.
package aider

import (
	"fmt"
	"regexp"
	"strings"

	"github.com/molecule-dev/molecule/go/core/agenttranscript"
)

type Reader struct{}

func (Reader) Format() string { return "aider" }
func (Reader) Label() string  { return "Aider" }

var normalize = strings.NewReplacer("\r\n", "\n", "\r", "\n")
var start = regexp.MustCompile(`^# aider chat started at (\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2})\s*$`)
var userLine = regexp.MustCompile(`^#### (.*?) {2}$`)
var toolLine = regexp.MustCompile(`^>(?: (.*?))? {2}$`)
var modelLine = regexp.MustCompile(`^(?:Main model|Model): (\S+) with `)
var appliedLine = regexp.MustCompile(`^Applied edit to (.+)$`)

func (Reader) Detect(input agenttranscript.Input) bool {
	for line := range strings.SplitSeq(normalize.Replace(input.Text), "\n") {
		if start.MatchString(line) {
			return true
		}
	}
	return false
}

type block struct {
	role  string
	lines []string
}

func blocks(lines []string) []block {
	var result []block
	for _, line := range lines {
		role, body := "assistant", line
		if user := userLine.FindStringSubmatch(line); len(user) > 0 {
			role, body = "user", user[1]
		} else if tool := toolLine.FindStringSubmatch(line); len(tool) > 0 {
			role, body = "tool", tool[1]
		}
		if n := len(result); n > 0 && result[n-1].role == role {
			result[n-1].lines = append(result[n-1].lines, body)
		} else {
			result = append(result, block{role, []string{body}})
		}
	}
	return result
}

func (r Reader) Read(input agenttranscript.Input) (agenttranscript.Session, error) {
	result := agenttranscript.Session{Format: r.Format(), Harness: r.Label(), Turns: []agenttranscript.Turn{}}
	models := map[string]bool{}
	var model string
	var segment []string
	sessionStarted := false
	for line := range strings.SplitSeq(normalize.Replace(input.Text), "\n") {
		if match := start.FindStringSubmatch(line); len(match) > 0 {
			if sessionStarted {
				appendSegment(&result, segment, models, &model)
			} else {
				result.StartedAt = match[1] + "T" + match[2]
			}
			sessionStarted, segment = true, nil
		} else if sessionStarted {
			segment = append(segment, line)
		}
	}
	if !sessionStarted {
		return agenttranscript.Session{}, fmt.Errorf("%w: expected an Aider history session header", agenttranscript.ErrUnrecognized)
	}
	appendSegment(&result, segment, models, &model)
	if len(models) == 1 {
		for value := range models {
			result.Model = value
		}
	}
	return result, nil
}

func appendSegment(session *agenttranscript.Session, lines []string, models map[string]bool, model *string) {
	current := -1
	var applied []string
	closeAssistant := func() {
		if current >= 0 {
			turn := &session.Turns[current]
			turn.Files = writes(turn.Text, applied)
		}
		current, applied = -1, nil
	}
	for _, part := range blocks(lines) {
		switch part.role {
		case "tool":
			for _, line := range part.lines {
				if match := modelLine.FindStringSubmatch(line); len(match) > 0 {
					*model = match[1]
					models[*model] = true
				}
				if match := appliedLine.FindStringSubmatch(line); current >= 0 && len(match) > 0 {
					applied = append(applied, strings.TrimSpace(match[1]))
				}
			}
		case "user":
			text := strings.TrimSpace(strings.Join(part.lines, "\n"))
			if text == "" || text == "<blank>" || strings.HasPrefix(text, "/") {
				continue
			}
			closeAssistant()
			session.Turns = append(session.Turns, agenttranscript.Turn{Role: agenttranscript.User, Text: text, Files: []agenttranscript.FileWrite{}})
		case "assistant":
			text := strings.TrimSpace(strings.Join(part.lines, "\n"))
			if text == "" {
				continue
			}
			if current < 0 {
				current = len(session.Turns)
				session.Turns = append(session.Turns, agenttranscript.Turn{Role: agenttranscript.Assistant, Text: text, Model: *model, Files: []agenttranscript.FileWrite{}})
			} else {
				session.Turns[current].Text += "\n\n" + text
			}
		}
	}
	closeAssistant()
}
