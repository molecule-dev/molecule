// Package copilotchat reads VS Code Chat exports for Copilot and other participants.
package copilotchat

import (
	"bytes"
	"encoding/json"
	"fmt"
	"strings"

	"github.com/molecule-dev/molecule/go/bonds/agenttranscript/internal/epoch"
	"github.com/molecule-dev/molecule/go/core/agenttranscript"
)

type Reader struct{}

func (Reader) Format() string { return "copilot-chat" }
func (Reader) Label() string  { return "GitHub Copilot Chat" }

type request struct {
	Message   json.RawMessage   `json:"message"`
	Response  []json.RawMessage `json:"response"`
	Timestamp *float64          `json:"timestamp"`
	Model     string            `json:"modelId"`
	System    bool              `json:"isSystemInitiated"`
	Hidden    bool              `json:"hiddenFromTranscript"`
}

type export struct {
	Participant *string   `json:"responderUsername"`
	Requests    []request `json:"requests"`
}

func parse(text string) (export, bool) {
	var session export
	if json.Unmarshal([]byte(text), &session) != nil || session.Participant == nil || session.Requests == nil {
		return export{}, false
	}
	for _, request := range session.Requests {
		message := bytes.TrimSpace(request.Message)
		if len(message) == 0 || (message[0] != '"' && message[0] != '{' && message[0] != '[') {
			return export{}, false
		}
	}
	return session, true
}

func (Reader) Detect(input agenttranscript.Input) bool {
	_, ok := parse(input.Text)
	return ok
}

func messageText(raw json.RawMessage) string {
	var text string
	if json.Unmarshal(raw, &text) == nil {
		return strings.TrimSpace(text)
	}
	var wrapped struct {
		Text string `json:"text"`
	}
	if json.Unmarshal(raw, &wrapped) == nil {
		return strings.TrimSpace(wrapped.Text)
	}
	return ""
}

func (r Reader) Read(input agenttranscript.Input) (agenttranscript.Session, error) {
	payload, ok := parse(input.Text)
	if !ok {
		if input.FileName != "" {
			return agenttranscript.Session{}, fmt.Errorf("%w: expected a GitHub Copilot Chat transcript (%s)", agenttranscript.ErrUnrecognized, input.FileName)
		}
		return agenttranscript.Session{}, fmt.Errorf("%w: expected a VS Code Chat export", agenttranscript.ErrUnrecognized)
	}
	harness := r.Label()
	if !strings.Contains(strings.ToLower(*payload.Participant), "copilot") {
		harness = "VS Code Chat (" + *payload.Participant + ")"
	}
	session := agenttranscript.Session{Format: r.Format(), Harness: harness, Turns: []agenttranscript.Turn{}}
	for _, request := range payload.Requests {
		if request.Hidden {
			continue
		}
		timestamp := epoch.ISO(request.Timestamp)
		if text := messageText(request.Message); text != "" && !request.System {
			session.Turns = append(session.Turns, agenttranscript.Turn{
				Role: agenttranscript.User, Text: text, Timestamp: timestamp, Files: []agenttranscript.FileWrite{},
			})
		}
		reply, writes := readResponse(request.Response)
		if reply == "" && len(writes) == 0 {
			continue
		}
		if index := len(session.Turns) - 1; index >= 0 && session.Turns[index].Role == agenttranscript.Assistant {
			turn := &session.Turns[index]
			if turn.Text != "" && reply != "" {
				turn.Text += "\n\n"
			}
			turn.Text += reply
			turn.Files = append(turn.Files, writes...)
			continue
		}
		session.Turns = append(session.Turns, agenttranscript.Turn{
			Role: agenttranscript.Assistant, Text: reply, Timestamp: timestamp, Model: request.Model, Files: writes,
		})
	}
	if len(session.Turns) > 0 {
		session.StartedAt = session.Turns[0].Timestamp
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
