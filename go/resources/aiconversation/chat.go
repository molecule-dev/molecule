package aiconversation

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"mime"
	"slices"
	"strings"

	"github.com/molecule-dev/molecule/go/core/ai"
	"github.com/molecule-dev/molecule/go/core/analytics"
	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/internal/resourcewire"
	"github.com/molecule-dev/molecule/go/internal/uuid"
)

func prepareAttachments(source []Attachment) ([]ai.Block, []AttachmentInfo, error) {
	if len(source) > 16 {
		return nil, nil, ErrAttachment
	}
	blocks := make([]ai.Block, 0, len(source))
	metadata := make([]AttachmentInfo, 0, len(source))
	for _, attachment := range source {
		media, params, err := mime.ParseMediaType(attachment.MediaType)
		kind, sub, hasSubtype := strings.Cut(media, "/")
		filename := attachment.Filename
		if err != nil || !hasSubtype || kind == "" || sub == "" || len(params) != 0 || len(filename) > 255 || strings.ContainsAny(filename, "\x00\r\n") ||
			attachment.Data == "" || len(attachment.Data) > 1<<20 {
			return nil, nil, ErrAttachment
		}
		decoded, err := base64.StdEncoding.Strict().DecodeString(attachment.Data)
		if err != nil {
			return nil, nil, ErrAttachment
		}
		block := ai.Block{Type: kind, MediaType: media, Data: attachment.Data, Filename: filename}
		switch {
		case media == "application/pdf":
			block.Type = "document"
		case kind == "image", kind == "audio", kind == "video":
			block.Filename = ""
		default:
			label := filename
			if label == "" {
				label = media
			}
			block = ai.Block{Type: "text", Text: "[Unsupported attachment: " + label + "]"}
		}
		blocks = append(blocks, block)
		metadata = append(metadata, AttachmentInfo{Filename: filename, MediaType: media, Size: len(decoded)})
	}
	return blocks, metadata, nil
}

func (s *Service) Chat(ctx context.Context, user, project string, input Input, emit Emit) error {
	if err := s.Authorize(ctx, user, project); err != nil {
		return err
	}
	if input.Message == "" || len(input.Message) > 1<<20 || strings.ContainsRune(input.Message, 0) {
		return ErrMessage
	}
	if input.Model != "" && !slices.Contains(s.models, input.Model) {
		return ErrModel
	}
	if emit == nil {
		return errors.New("conversation: stream receiver required")
	}
	blocks, metadata, err := prepareAttachments(input.Attachments)
	if err != nil {
		return err
	}
	message := Message{Role: ai.User, Content: input.Message, Attachments: metadata}
	conversation, err := s.appendMessage(ctx, user, project, "", message)
	if err != nil {
		return err
	}
	s.track(ctx, "conversation.message_sent", project, conversation.ID, nil)
	if err := emit(Event{Event: ai.Event{Type: "conversation", ID: conversation.ID}}); err != nil {
		return err
	}
	if s.provider == nil {
		return finishWithError(emit, "conversation.error.aiNotConfigured", "AI provider not configured")
	}
	model := input.Model
	if model == "" && slices.Contains(s.models, conversation.Context.Model) {
		model = conversation.Context.Model
	}
	return s.reply(ctx, user, conversation, model, blocks, emit)
}

func (s *Service) appendMessage(ctx context.Context, user, project, id string, message Message) (Conversation, error) {
	var result Conversation
	err := s.edit(ctx, user, project, func(ctx context.Context, tx database.DataStore) error {
		now := s.clock().UTC()
		message.Timestamp = resourcewire.Time(now)
		value, err := lookup(ctx, tx, project, id)
		if errors.Is(err, ErrNotFound) && id == "" {
			value = Conversation{ID: uuid.New(), ProjectID: project, Messages: []Message{message},
				CreatedAt: resourcewire.Time(now), UpdatedAt: resourcewire.Time(now)}
			data, err := json.Marshal(value.Messages)
			if err != nil {
				return err
			}
			_, err = tx.Create(ctx, table, database.Record{"id": value.ID, "projectId": project, "messages": string(data),
				"aiContext": `{}`, "createdAt": now, "updatedAt": now})
			result = value
			return err
		}
		if err != nil {
			return err
		}
		value.Messages = append(value.Messages, message)
		data, err := json.Marshal(value.Messages)
		if err != nil {
			return err
		}
		if _, err := tx.UpdateByID(ctx, table, value.ID, database.Record{"messages": string(data), "updatedAt": now}); err != nil {
			return err
		}
		value.UpdatedAt = resourcewire.Time(now)
		result = value
		return nil
	})
	return result, err
}

func providerRequest(value Conversation, model string, attachments []ai.Block) ai.Chat {
	messages := make([]ai.Message, 0, len(value.Messages)+1)
	if value.Context.System != "" {
		messages = append(messages, ai.Message{Role: ai.System, Text: &value.Context.System})
	}
	for i, message := range value.Messages {
		entry := ai.Message{Role: message.Role, Text: &message.Content}
		if i == len(value.Messages)-1 && len(attachments) != 0 {
			entry.Text = nil
			entry.Blocks = append([]ai.Block{{Type: "text", Text: message.Content}}, attachments...)
		}
		messages = append(messages, entry)
	}
	return ai.Chat{Model: model, Messages: messages, MaxTokens: 4096}
}

func finishWithError(emit Emit, key, message string) error {
	if err := emit(Event{Event: ai.Event{Type: "error"}, ErrorKey: key, Message: message}); err != nil {
		return err
	}
	return emit(Event{Event: ai.Event{Type: "done"}})
}

func (s *Service) reply(ctx context.Context, user string, conversation Conversation, model string, attachments []ai.Block, emit Emit) error {
	request := providerRequest(conversation, model, attachments)
	var text strings.Builder
	var tools []ToolCall
	var usage *ai.Usage
	var terminal bool
	err := s.provider.Chat(ctx, request, func(event ai.Event) error {
		if err := ctx.Err(); err != nil {
			return err
		}
		switch event.Type {
		case "text":
			if len(event.Content) > 1<<20-text.Len() {
				return ErrReplyLimit
			}
			text.WriteString(event.Content)
		case "tool_use":
			if len(tools) >= 128 || len(event.Input) > 1<<16 {
				return ErrReplyLimit
			}
			toolInput := slices.Clone(event.Input)
			if len(toolInput) == 0 {
				toolInput = json.RawMessage("null")
			}
			tools = append(tools, ToolCall{ID: event.ID, Name: event.Name, Input: toolInput})
		case "usage", "done":
			if event.Usage != nil {
				value := *event.Usage
				usage = &value
			}
			terminal = terminal || event.Type == "done"
			return nil
		case "error":
			return ai.ErrProvider
		default:
			return nil
		}
		return emit(Event{Event: ai.Event{Type: event.Type, Content: event.Content, ID: event.ID, Name: event.Name, Input: event.Input}})
	})
	if ctx.Err() != nil {
		return ctx.Err()
	}
	if text.Len() != 0 || len(tools) != 0 {
		message := Message{Role: ai.Assistant, Content: text.String(), ToolCalls: tools}
		_, writeErr := s.appendMessage(ctx, user, conversation.ProjectID, conversation.ID, message)
		if writeErr != nil && !errors.Is(writeErr, ErrNotFound) && !errors.Is(writeErr, ErrForbidden) {
			return finishWithError(emit, "conversation.error.updateFailed", "Failed to update conversation")
		}
	}
	if err != nil || !terminal {
		s.track(ctx, "conversation.ai_error", conversation.ProjectID, conversation.ID, nil)
		return finishWithError(emit, "conversation.error.streamError", "AI streaming error")
	}
	if usage != nil && (usage.InputTokens > 0 || usage.OutputTokens > 0) {
		s.track(ctx, "conversation.ai_response", conversation.ProjectID, conversation.ID, analytics.Properties{
			"model": request.Model, "inputTokens": usage.InputTokens, "outputTokens": usage.OutputTokens, "toolCallCount": len(tools),
		})
	}
	return emit(Event{Event: ai.Event{Type: "done", Usage: usage}})
}
