package ai

import (
	"bytes"
	"encoding/json"
	"errors"
)

type messageJSON struct {
	Role      Role            `json:"role"`
	Content   json.RawMessage `json:"content"`
	Reasoning string          `json:"reasoning,omitempty"`
}

// MarshalJSON writes the string or structured content used in a shared chat history.
func (message Message) MarshalJSON() ([]byte, error) {
	if !validRole(message.Role) || message.Text != nil && len(message.Blocks) != 0 {
		return nil, errors.New("ai: invalid chat message role or content")
	}
	wire := messageJSON{Role: message.Role, Reasoning: message.Reasoning}
	var err error
	if message.Text != nil {
		wire.Content, err = json.Marshal(message.Text)
	} else {
		blocks := message.Blocks
		if blocks == nil {
			blocks = []Block{}
		}
		wire.Content, err = json.Marshal(blocks)
	}
	if err != nil {
		return nil, err
	}
	return json.Marshal(wire)
}

// UnmarshalJSON leaves the receiver unchanged when the chat message is invalid.
func (message *Message) UnmarshalJSON(data []byte) error {
	var wire messageJSON
	if err := json.Unmarshal(data, &wire); err != nil {
		return err
	}
	content := bytes.TrimSpace(wire.Content)
	if !validRole(wire.Role) || len(content) == 0 {
		return errors.New("ai: invalid chat message role or missing content")
	}
	decoded := Message{Role: wire.Role, Reasoning: wire.Reasoning}
	switch content[0] {
	case '"':
		if err := json.Unmarshal(wire.Content, &decoded.Text); err != nil {
			return err
		}
	case '[':
		if err := json.Unmarshal(wire.Content, &decoded.Blocks); err != nil {
			return err
		}
	default:
		return errors.New("ai: chat content must be text or structured blocks")
	}
	*message = decoded
	return nil
}

func validRole(role Role) bool { return role == User || role == Assistant || role == System }
