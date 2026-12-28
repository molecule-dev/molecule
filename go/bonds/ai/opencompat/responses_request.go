package opencompat

import (
	"encoding/json"
	"errors"
	"slices"
	"strings"

	"github.com/molecule-dev/molecule/go/core/ai"
)

const responseReplayPrefix = "openai-responses-items:v1:"
const moonshotResponseReplayPrefix = "moonshot-responses-items:v1:"

func responsesBody(input ai.Chat, model, provider string) (map[string]any, error) {
	moonshot, xai := provider == "moonshot", provider == "xai"
	alibaba, minimax := provider == "alibaba", provider == "minimax"
	vendorUser := xai || alibaba || minimax
	var instructions string
	if moonshot || vendorUser {
		instructions, input.System = input.System, ""
	}
	messages, err := responsesHistory(input, model, provider)
	if err != nil {
		return nil, err
	}
	body := make(map[string]any, len(input.ExtraBody)+8)
	for key, value := range input.ExtraBody {
		switch strings.ToLower(key) {
		case "model", "input", "stream", "tools", "tool_choice", "max_output_tokens", "store", "include", "user", "safety_identifier",
			"instructions", "background", "previous_response_id", "conversation":
			continue
		}
		if key == "" || strings.TrimSpace(key) != key || !json.Valid(value) {
			return nil, errors.New("ai: invalid provider request extension")
		}
		body[key] = value
	}
	body["model"], body["input"], body["store"] = model, messages, false
	if moonshot || vendorUser {
		if instructions != "" {
			body["instructions"] = instructions
		}
	} else {
		body["include"] = []string{"reasoning.encrypted_content"}
	}
	if !input.NonStreaming {
		body["stream"] = true
	}
	if input.MaxTokens > 0 {
		body["max_output_tokens"] = input.MaxTokens
	}
	if input.Temperature != nil && !moonshot && !minimax {
		body["temperature"] = *input.Temperature
	}
	if input.Thinking != nil {
		// Moonshot takes only a level the CATALOG model documents (see moonshotEffortLevels).
		if effort := input.Thinking.Effort; effort != "" && (!moonshot || slices.Contains(moonshotEffortLevels(input.Model), effort)) {
			body["reasoning"] = map[string]string{"effort": effort}
		}
	}
	if id := input.EndUserID.Value(); id != "" {
		if vendorUser {
			body["user"] = id
		} else {
			body["safety_identifier"] = id
		}
	}
	if minimax {
		metadata := map[string]json.RawMessage{}
		_ = json.Unmarshal(input.ExtraBody["metadata"], &metadata)
		if metadata == nil {
			metadata = map[string]json.RawMessage{}
		}
		metadata["mol_request_id"], _ = json.Marshal(input.RequestID)
		body["metadata"] = metadata
	}
	tools, err := responsesTools(input)
	if err != nil {
		return nil, err
	}
	if len(tools) > 0 {
		body["tools"] = tools
	}
	if choice := input.ToolChoice; choice != nil && !moonshot {
		if !(choice.Mode == ai.ToolRequired && choice.Name == "" && len(tools) > 0) {
			if err := choice.Validate(input.Tools); err != nil {
				return nil, err
			}
		}
		if choice.Mode == ai.ToolNamed {
			body["tool_choice"] = map[string]string{"type": "function", "name": choice.Name}
		} else if choice.Mode == ai.ToolRequired {
			body["tool_choice"] = choice.Mode
		}
	}
	return body, nil
}

func responsesTools(input ai.Chat) ([]map[string]any, error) {
	tools := make([]map[string]any, 0, len(input.Tools)+len(input.ServerTools))
	for _, tool := range input.Tools {
		if tool.Name == "" || !json.Valid(tool.Schema) {
			return nil, errors.New("ai: tool name and JSON schema are required")
		}
		tools = append(tools, map[string]any{"type": "function", "name": tool.Name,
			"description": tool.Description, "parameters": tool.Schema, "strict": false})
	}
	for _, tool := range input.ServerTools {
		wire, err := tool.WireOptions()
		if err != nil {
			return nil, err
		}
		wire["type"] = tool.Type
		tools = append(tools, wire)
	}
	return tools, nil
}

func responsesHistory(input ai.Chat, model, provider string) ([]any, error) {
	result := make([]any, 0, len(input.Messages)+1)
	if input.System != "" {
		result = append(result, map[string]any{"role": "developer", "content": input.System})
	}
	for _, message := range input.Messages {
		if message.Role != ai.User && message.Role != ai.Assistant && message.Role != ai.System || message.Text != nil && len(message.Blocks) > 0 {
			return nil, errors.New("ai: invalid message role or content")
		}
		if message.Text != nil {
			result = append(result, map[string]any{"role": message.Role, "content": *message.Text})
			continue
		}
		var content []map[string]any
		flush := func() {
			if len(content) != 0 {
				result = append(result, map[string]any{"role": message.Role, "content": content})
				content = nil
			}
		}
		for _, block := range message.Blocks {
			switch block.Type {
			case "tool_use":
				flush()
				if message.Role != ai.Assistant || block.ID == "" || block.Name == "" || len(block.Input) > 0 && !json.Valid(block.Input) {
					return nil, errors.New("ai: invalid prior tool call")
				}
				arguments := string(block.Input)
				if arguments == "" {
					arguments = "{}"
				}
				for _, item := range responsesReplay(block.Signature, model, provider) {
					result = append(result, item)
				}
				result = append(result, map[string]any{"type": "function_call", "call_id": block.ID,
					"name": block.Name, "arguments": arguments})
			case "tool_result":
				flush()
				if block.ToolUseID == "" || !json.Valid(block.Result) {
					return nil, errors.New("ai: invalid tool result")
				}
				output := string(block.Result)
				if len(block.Result) > 0 && block.Result[0] == '"' {
					_ = json.Unmarshal(block.Result, &output)
				}
				result = append(result, map[string]any{"type": "function_call_output", "call_id": block.ToolUseID, "output": output})
			default:
				part, err := responsesPart(message.Role, block)
				if err != nil {
					return nil, err
				}
				content = append(content, part)
			}
		}
		flush()
	}
	if len(result) == 0 {
		return nil, errors.New("ai: conversation messages are required")
	}
	return result, nil
}

func responsesPart(role ai.Role, block ai.Block) (map[string]any, error) {
	textType := "input_text"
	if role == ai.Assistant {
		textType = "output_text"
	}
	switch block.Type {
	case "text":
		return map[string]any{"type": textType, "text": block.Text}, nil
	case "image":
		switch block.MediaType {
		case "image/png", "image/jpeg", "image/webp", "image/gif":
			return map[string]any{"type": "input_image", "image_url": "data:" + block.MediaType + ";base64," + block.Data}, nil
		}
	case "document", "audio", "video":
		return map[string]any{"type": textType, "text": unsupportedAttachment(block)}, nil
	}
	return nil, errors.New("ai: unsupported rich content block")
}

func unsupportedAttachment(block ai.Block) string {
	label := strings.ToUpper(block.Type[:1]) + block.Type[1:]
	return "[" + label + " attachment (" + block.MediaType + ") — not supported by this provider]"
}

type replayItems struct {
	Model string            `json:"model"`
	Items []json.RawMessage `json:"items"`
}

func replayPrefixFor(provider string) string {
	switch provider {
	case "moonshot":
		return moonshotResponseReplayPrefix
	case "xai":
		return "xai-responses-items:v1:"
	case "alibaba":
		return "alibaba-responses-items:v1:"
	case "minimax":
		return ""
	default:
		return responseReplayPrefix
	}
}

func responsesReplay(signature, model, provider string) []json.RawMessage {
	prefix := replayPrefixFor(provider)
	if prefix == "" {
		return nil
	}
	payload, found := strings.CutPrefix(signature, prefix)
	if !found || len(payload) > 2<<20 {
		return nil
	}
	var replay replayItems
	if json.Unmarshal([]byte(payload), &replay) != nil {
		return nil
	}
	var items []json.RawMessage
	for _, raw := range replay.Items {
		var item struct{ Type string }
		if json.Unmarshal(raw, &item) == nil && (item.Type == "web_search_call" || item.Type == "reasoning" && replay.Model == model) {
			items = append(items, raw)
		}
	}
	return items
}
