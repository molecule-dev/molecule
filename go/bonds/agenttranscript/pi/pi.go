// Package pi reads Pi session files and completed messages from JSON-mode streams.
package pi

import (
	"bytes"
	"encoding/json"
	"fmt"
	"slices"
	"strings"

	"github.com/molecule-dev/molecule/go/bonds/agenttranscript/internal/epoch"
	"github.com/molecule-dev/molecule/go/core/agenttranscript"
)

type Reader struct{}

func (Reader) Format() string { return "pi" }
func (Reader) Label() string  { return "Pi" }

type header struct {
	Type      string          `json:"type"`
	Version   json.RawMessage `json:"version"`
	ID        *string         `json:"id"`
	Directory *string         `json:"cwd"`
	Timestamp string          `json:"timestamp"`
}

func parseHeader(text string) (header, string, bool) {
	first, tail, _ := strings.Cut(text, "\n")
	var h header
	if json.Unmarshal([]byte(first), &h) != nil || h.Type != "session" || h.ID == nil || h.Directory == nil {
		return header{}, "", false
	}
	if len(h.Version) > 0 {
		var version float64
		if json.Unmarshal(h.Version, &version) != nil || version < 1 || version > 3 {
			return header{}, "", false
		}
	}
	return h, tail, true
}

type message struct {
	Role      string          `json:"role"`
	Content   json.RawMessage `json:"content"`
	Model     string          `json:"model"`
	CallID    string          `json:"toolCallId"`
	IsError   bool            `json:"isError"`
	Timestamp *float64        `json:"timestamp"`
}

type record struct {
	Type      string   `json:"type"`
	ID        *string  `json:"id"`
	ParentID  string   `json:"parentId"`
	Timestamp string   `json:"timestamp"`
	Message   *message `json:"message"`
	CallID    string   `json:"toolCallId"`
	IsError   *bool    `json:"isError"`
}

type exchange struct {
	message   *message
	timestamp string
}

func conversation(records []record) []exchange {
	byID := make(map[string]*record)
	var last *record
	for i := range records {
		entry := &records[i]
		if entry.ID != nil {
			byID[*entry.ID] = entry
			last = entry
		}
	}
	var exchanges []exchange
	if last == nil {
		for _, entry := range records {
			if entry.Type == "message_end" && entry.Message != nil {
				exchanges = append(exchanges, exchange{entry.Message, epoch.ISO(entry.Message.Timestamp)})
			}
		}
		return exchanges
	}
	seen := make(map[string]struct{})
	for entry := last; entry != nil; {
		id := *entry.ID
		if _, exists := seen[id]; exists {
			break
		}
		seen[id] = struct{}{}
		if entry.Type == "message" && entry.Message != nil {
			exchanges = append(exchanges, exchange{entry.Message, entry.Timestamp})
		}
		if entry.ParentID == "" {
			break
		}
		entry = byID[entry.ParentID]
	}
	slices.Reverse(exchanges)
	return exchanges
}

func (m message) content() (string, []block) {
	if bytes.HasPrefix(bytes.TrimSpace(m.Content), []byte{'"'}) {
		var prose string
		if json.Unmarshal(m.Content, &prose) == nil {
			return strings.TrimSpace(prose), nil
		}
	}
	var blocks []block
	if json.Unmarshal(m.Content, &blocks) != nil {
		return "", nil
	}
	var prose []string
	for _, block := range blocks {
		if text := strings.TrimSpace(block.Text); block.Type == "text" && text != "" {
			prose = append(prose, text)
		}
	}
	return strings.Join(prose, "\n\n"), blocks
}

func (Reader) Detect(input agenttranscript.Input) bool {
	_, _, ok := parseHeader(input.Text)
	return ok
}

func (r Reader) Read(input agenttranscript.Input) (agenttranscript.Session, error) {
	h, tail, ok := parseHeader(input.Text)
	if !ok {
		if input.FileName != "" {
			return agenttranscript.Session{}, fmt.Errorf("%w: expected a Pi transcript (%s)", agenttranscript.ErrUnrecognized, input.FileName)
		}
		return agenttranscript.Session{}, fmt.Errorf("%w: expected a Pi session or JSON-mode stream", agenttranscript.ErrUnrecognized)
	}
	var records []record
	for line := range strings.SplitSeq(tail, "\n") {
		var entry record
		if json.Unmarshal([]byte(line), &entry) == nil {
			records = append(records, entry)
		}
	}
	exchanges := conversation(records)
	succeeded := make(map[string]struct{})
	for _, exchange := range exchanges {
		message := exchange.message
		if message.Role == "toolResult" && !message.IsError && message.CallID != "" {
			succeeded[message.CallID] = struct{}{}
		}
	}
	for _, record := range records {
		if record.Type == "tool_execution_end" && record.IsError != nil && !*record.IsError && record.CallID != "" {
			succeeded[record.CallID] = struct{}{}
		}
	}
	session := agenttranscript.Session{Format: r.Format(), Harness: r.Label(), StartedAt: h.Timestamp, Turns: []agenttranscript.Turn{}}
	current := -1
	for _, exchange := range exchanges {
		message := exchange.message
		role := agenttranscript.Role(message.Role)
		if role != agenttranscript.User && role != agenttranscript.Assistant {
			continue
		}
		text, blocks := message.content()
		if role == agenttranscript.User {
			if text != "" {
				session.Turns = append(session.Turns, agenttranscript.Turn{
					Role: role, Text: text, Timestamp: exchange.timestamp, Files: []agenttranscript.FileWrite{},
				})
				current = -1
			}
			continue
		}
		if current < 0 {
			current = len(session.Turns)
			session.Turns = append(session.Turns, agenttranscript.Turn{
				Role: role, Timestamp: exchange.timestamp, Model: message.Model, Files: []agenttranscript.FileWrite{},
			})
		}
		turn := &session.Turns[current]
		if turn.Text != "" && text != "" {
			turn.Text += "\n\n"
		}
		turn.Text += text
		for _, block := range blocks {
			if _, found := succeeded[block.ID]; block.Type == "toolCall" && found {
				turn.Files = append(turn.Files, block.writes()...)
			}
		}
	}
	session.Turns = slices.DeleteFunc(session.Turns, func(turn agenttranscript.Turn) bool {
		return turn.Role == agenttranscript.Assistant && turn.Text == "" && len(turn.Files) == 0
	})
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
