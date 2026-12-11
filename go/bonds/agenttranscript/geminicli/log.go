package geminicli

import (
	"bytes"
	"encoding/json"
	"slices"
	"strings"

	"github.com/molecule-dev/molecule/go/core/agenttranscript"
)

type record struct {
	SessionID *string         `json:"sessionId"`
	Project   *string         `json:"projectHash"`
	ID        *string         `json:"id"`
	Rewind    *string         `json:"$rewindTo"`
	Set       *record         `json:"$set"`
	StartedAt string          `json:"startTime"`
	Messages  []record        `json:"messages"`
	Type      string          `json:"type"`
	Timestamp string          `json:"timestamp"`
	Model     string          `json:"model"`
	Display   json.RawMessage `json:"displayContent"`
	Content   json.RawMessage `json:"content"`
	Tools     json.RawMessage `json:"toolCalls"`
}

func (r record) isHeader() bool { return r.SessionID != nil && r.Project != nil }

func replayLog(text string) (string, []record) {
	index := make(map[string]record)
	var order []string
	add := func(item record) {
		if item.ID == nil {
			return
		}
		id := *item.ID
		if _, exists := index[id]; !exists {
			order = append(order, id)
		}
		index[id] = item
	}
	var startedAt string
	for line := range strings.SplitSeq(text, "\n") {
		var item record
		if json.Unmarshal([]byte(line), &item) != nil {
			continue
		}
		switch {
		case item.Rewind != nil:
			at := slices.Index(order, *item.Rewind)
			if at < 0 {
				at = 0
			}
			for _, id := range order[at:] {
				delete(index, id)
			}
			order = order[:at]
		case item.ID != nil:
			add(item)
		case item.Set != nil:
			if item.Set.Messages != nil {
				clear(index)
				order = nil
				for _, message := range item.Set.Messages {
					add(message)
				}
			}
			if item.Set.StartedAt != "" {
				startedAt = item.Set.StartedAt
			}
		case item.isHeader():
			if item.StartedAt != "" {
				startedAt = item.StartedAt
			}
			for _, message := range item.Messages {
				add(message)
			}
		}
	}
	out := make([]record, 0, len(order))
	for _, id := range order {
		out = append(out, index[id])
	}
	return startedAt, out
}

func turnsOfRecords(records []record) []agenttranscript.Turn {
	turns := []agenttranscript.Turn{}
	current := -1
	for _, item := range records {
		if item.Type != "user" && item.Type != "gemini" {
			continue
		}
		data := item.Display
		if len(data) == 0 || bytes.Equal(data, []byte("null")) {
			data = item.Content
		}
		text := strings.TrimSpace(partText(data))
		if item.Type == "user" {
			if text != "" && !injected(text) {
				turns = append(turns, newTurn(agenttranscript.User, text, item.Timestamp, ""))
				current = -1
			}
			continue
		}
		if current < 0 {
			current = len(turns)
			turns = append(turns, newTurn(agenttranscript.Assistant, "", item.Timestamp, item.Model))
		}
		assistant := &turns[current]
		if assistant.Model == "" {
			assistant.Model = item.Model
		}
		appendText(assistant, text)
		var tools []json.RawMessage
		if json.Unmarshal(item.Tools, &tools) != nil {
			continue
		}
		for _, raw := range tools {
			var call call
			if json.Unmarshal(raw, &call) == nil && call.Status == "success" {
				if write := call.write(); write != nil {
					assistant.Files = append(assistant.Files, *write)
				}
			}
		}
	}
	return turns
}
