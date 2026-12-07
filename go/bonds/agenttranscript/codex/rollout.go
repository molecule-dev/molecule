package codex

import (
	"encoding/json"
	"regexp"
	"strings"

	"github.com/molecule-dev/molecule/go/core/agenttranscript"
)

type record struct {
	Type      string `json:"type"`
	Timestamp string `json:"timestamp"`
	Payload   struct {
		Type      string  `json:"type"`
		Role      string  `json:"role"`
		Model     string  `json:"model"`
		Version   string  `json:"cli_version"`
		Timestamp string  `json:"timestamp"`
		Input     *string `json:"input"`
		Arguments string  `json:"arguments"`
		Content   []struct {
			Type string `json:"type"`
			Text string `json:"text"`
		} `json:"content"`
	} `json:"payload"`
}

func looksLikeRollout(text string) bool {
	var first record
	return json.Unmarshal([]byte(firstLine(text)), &first) == nil && first.Type == "session_meta"
}

var injected = regexp.MustCompile(`(?is)^\s*<([a-z_][a-z0-9_]*)\b[^>]*>.*</([a-z_][a-z0-9_]*)>\s*$`)

func injectedMessage(text string) bool {
	match := injected.FindStringSubmatch(text)
	return len(match) > 0 && strings.EqualFold(match[1], match[2])
}

func (r record) typedText(kind string) string {
	var blocks []string
	for _, block := range r.Payload.Content {
		if block.Type != kind || strings.TrimSpace(block.Text) == "" || kind == "input_text" && injectedMessage(block.Text) {
			continue
		}
		blocks = append(blocks, strings.TrimSpace(block.Text))
	}
	return strings.Join(blocks, "\n\n")
}

func readRollout(text string, session *agenttranscript.Session) {
	models := make(map[string]struct{})
	var model string
	current := -1
	assistant := func(timestamp string) *agenttranscript.Turn {
		if current < 0 {
			current = len(session.Turns)
			session.Turns = append(session.Turns, newTurn(agenttranscript.Assistant, "", timestamp, model))
		}
		return &session.Turns[current]
	}
	for line := range strings.SplitSeq(text, "\n") {
		var item record
		if json.Unmarshal([]byte(line), &item) != nil {
			continue
		}
		p := item.Payload
		switch {
		case item.Type == "session_meta":
			session.HarnessVersion = p.Version
			session.StartedAt = p.Timestamp
			if session.StartedAt == "" {
				session.StartedAt = item.Timestamp
			}
		case item.Type == "turn_context" && p.Model != "":
			model = p.Model
			models[model] = struct{}{}
		case item.Type == "response_item" && p.Type == "message" && p.Role == "user":
			if typed := item.typedText("input_text"); typed != "" {
				current = -1
				session.Turns = append(session.Turns, newTurn(agenttranscript.User, typed, item.Timestamp, ""))
			}
		case item.Type == "response_item" && p.Type == "message" && p.Role == "assistant":
			if typed := item.typedText("output_text"); typed != "" {
				appendText(&assistant(item.Timestamp).Text, typed)
			}
		case item.Type == "response_item" && strings.HasSuffix(p.Type, "call"):
			input := p.Arguments
			if p.Input != nil {
				input = *p.Input
			}
			for _, patch := range findPatches(input) {
				if writes := writesOfPatch(patch); len(writes) > 0 {
					turn := assistant(item.Timestamp)
					turn.Files = append(turn.Files, writes...)
				}
			}
		}
	}
	if len(models) == 1 {
		session.Model = model
	}
}
