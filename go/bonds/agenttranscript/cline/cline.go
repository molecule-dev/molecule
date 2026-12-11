// Package cline reads Cline and Roo Code UI message exports.
package cline

import (
	"encoding/json"
	"fmt"
	"slices"
	"strings"

	"github.com/molecule-dev/molecule/go/bonds/agenttranscript/internal/epoch"
	"github.com/molecule-dev/molecule/go/core/agenttranscript"
)

type Reader struct{}

func (Reader) Format() string { return "cline" }
func (Reader) Label() string  { return "Cline / Roo Code" }

type message struct {
	Time    *float64 `json:"ts"`
	Type    string   `json:"type"`
	Say     string   `json:"say"`
	Ask     string   `json:"ask"`
	Text    string   `json:"text"`
	Partial bool     `json:"partial"`
}

func parse(text string) []message {
	var messages []message
	if json.Unmarshal([]byte(text), &messages) != nil || len(messages) == 0 {
		return nil
	}
	for _, m := range messages {
		if m.Time == nil || (m.Type != "say" && m.Type != "ask") {
			return nil
		}
	}
	return messages
}

func (Reader) Detect(input agenttranscript.Input) bool {
	return slices.ContainsFunc(parse(input.Text), func(m message) bool {
		return m.Say == "task" || m.Say == "text" || m.Say == "user_feedback"
	})
}

func question(text string) string {
	var payload struct {
		Question *string `json:"question"`
		Response *string `json:"response"`
	}
	if json.Unmarshal([]byte(text), &payload) == nil {
		if payload.Question != nil {
			return *payload.Question
		}
		if payload.Response != nil {
			return *payload.Response
		}
	}
	return text
}

func (r Reader) Read(input agenttranscript.Input) (agenttranscript.Session, error) {
	messages := parse(input.Text)
	if messages == nil {
		if input.FileName != "" {
			return agenttranscript.Session{}, fmt.Errorf("%w: expected a Cline / Roo Code transcript (%s)", agenttranscript.ErrUnrecognized, input.FileName)
		}
		return agenttranscript.Session{}, fmt.Errorf("%w: expected a Cline / Roo Code UI message export", agenttranscript.ErrUnrecognized)
	}
	isCline := slices.ContainsFunc(messages, func(m message) bool { return m.Say == "task" })
	harness := "Roo Code"
	if isCline {
		harness = "Cline"
	}
	session := agenttranscript.Session{
		Format: r.Format(), Harness: harness, StartedAt: epoch.ISO(messages[0].Time), Turns: []agenttranscript.Turn{},
	}
	current := -1
	user := func(text string, timestamp *float64) {
		if text = strings.TrimSpace(text); text != "" {
			session.Turns = append(session.Turns, agenttranscript.Turn{
				Role: agenttranscript.User, Text: text, Timestamp: epoch.ISO(timestamp), Files: []agenttranscript.FileWrite{},
			})
			current = -1
		}
	}
	reply := func(text string, timestamp *float64) *agenttranscript.Turn {
		if current < 0 {
			current = len(session.Turns)
			session.Turns = append(session.Turns, agenttranscript.Turn{
				Role: agenttranscript.Assistant, Timestamp: epoch.ISO(timestamp), Files: []agenttranscript.FileWrite{},
			})
		}
		turn := &session.Turns[current]
		if text = strings.TrimSpace(text); text != "" && !strings.HasSuffix(turn.Text, text) {
			if turn.Text != "" {
				turn.Text += "\n\n"
			}
			turn.Text += text
		}
		return turn
	}
	sawTask := false
	seen := make(map[[3]string]struct{})
	for _, m := range messages {
		if m.Partial {
			continue
		}
		switch {
		case m.Type == "say" && m.Say == "task":
			user(m.Text, m.Time)
			sawTask = true
		case m.Type == "say" && m.Say == "text":
			if !isCline && !sawTask {
				user(m.Text, m.Time)
				sawTask = true
			} else {
				reply(m.Text, m.Time)
			}
		case m.Type == "say" && m.Say == "user_feedback":
			user(m.Text, m.Time)
		case m.Say == "completion_result" || m.Ask == "completion_result":
			reply(m.Text, m.Time)
		case m.Type == "ask" && (m.Ask == "followup" || m.Ask == "plan_mode_respond"):
			reply(question(m.Text), m.Time)
		case m.Say == "tool" || m.Ask == "tool":
			writes := writesOf(m.Text)
			if len(writes) == 0 {
				continue
			}
			turn := reply("", m.Time)
			for _, write := range writes {
				key := [3]string{write.Path, string(write.Kind), write.Text}
				if _, exists := seen[key]; !exists {
					seen[key] = struct{}{}
					turn.Files = append(turn.Files, write)
				}
			}
		}
	}
	session.Turns = slices.DeleteFunc(session.Turns, func(turn agenttranscript.Turn) bool {
		return turn.Role == agenttranscript.Assistant && turn.Text == "" && len(turn.Files) == 0
	})
	return session, nil
}
