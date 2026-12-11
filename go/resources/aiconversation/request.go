package aiconversation

import (
	"encoding/json"

	"github.com/molecule-dev/molecule/go/utilities/validation"
)

// DecodeChatInput reads the conversation route's case-sensitive JSON fields.
// MIME, size, and model policy remain enforced when the service uses the input.
func DecodeChatInput(raw json.RawMessage) (Input, error) {
	var fields map[string]json.RawMessage
	var input Input
	if json.Unmarshal(raw, &fields) != nil || json.Unmarshal(fields["message"], &input.Message) != nil || input.Message == "" {
		return Input{}, ErrMessage
	}
	if value := fields["model"]; len(value) != 0 && json.Unmarshal(value, &input.Model) != nil {
		return Input{}, ErrMessage
	}
	value := fields["attachments"]
	if len(value) == 0 {
		return input, nil
	}
	var entries []json.RawMessage
	if validation.JSONType(value) != "array" || json.Unmarshal(value, &entries) != nil {
		return Input{}, ErrMessage
	}
	input.Attachments = make([]Attachment, 0, len(entries))
	for _, entry := range entries {
		var fields map[string]json.RawMessage
		var attachment Attachment
		if json.Unmarshal(entry, &fields) != nil || validation.JSONType(fields["mediaType"]) != "string" ||
			validation.JSONType(fields["data"]) != "string" || json.Unmarshal(fields["mediaType"], &attachment.MediaType) != nil ||
			json.Unmarshal(fields["data"], &attachment.Data) != nil {
			return Input{}, ErrMessage
		}
		if value := fields["filename"]; len(value) != 0 && json.Unmarshal(value, &attachment.Filename) != nil {
			return Input{}, ErrMessage
		}
		input.Attachments = append(input.Attachments, attachment)
	}
	return input, nil
}

// DecodeUpdateInput reads the conversation context update body.
// When aiContext is omitted, nil is returned without error; when present it must be a JSON object.
func DecodeUpdateInput(raw json.RawMessage) (*Context, error) {
	if len(raw) == 0 {
		return nil, nil
	}
	var fields map[string]json.RawMessage
	if validation.JSONType(raw) != "object" || json.Unmarshal(raw, &fields) != nil {
		return nil, ErrContext
	}
	value, present := fields["aiContext"]
	if !present || len(value) == 0 {
		return nil, nil
	}
	if validation.JSONType(value) != "object" {
		return nil, ErrContext
	}
	var ctx Context
	if err := json.Unmarshal(value, &ctx); err != nil {
		return nil, ErrContext
	}
	return &ctx, nil
}
