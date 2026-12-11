// Package aiconversation stores private project history and streams bonded AI replies.
package aiconversation

import (
	"encoding/json"
	"errors"

	"github.com/molecule-dev/molecule/go/core/ai"
)

const Category = "resource.ai-conversation"

var (
	ErrForbidden  = errors.New("conversation: project access denied")
	ErrNotFound   = errors.New("conversation: missing record")
	ErrIDRequired = errors.New("conversation: more than one conversation exists for the project")
	ErrMessage    = errors.New("conversation: a message is required")
	ErrAttachment = errors.New("conversation: invalid attachment")
	ErrModel      = errors.New("conversation: requested model is unavailable")
	ErrReplyLimit = errors.New("conversation: reply exceeded storage limit")
	ErrContext    = errors.New("conversation: invalid AI context")
)

type ToolCall struct {
	ID     string          `json:"id"`
	Name   string          `json:"name"`
	Input  json.RawMessage `json:"input"`
	Output json.RawMessage `json:"output,omitempty"`
}

type AttachmentInfo struct {
	Filename  string `json:"filename"`
	MediaType string `json:"mediaType"`
	Size      int    `json:"size"`
}

type Message struct {
	Role        ai.Role          `json:"role"`
	Content     string           `json:"content"`
	ToolCalls   []ToolCall       `json:"toolCalls,omitempty"`
	Attachments []AttachmentInfo `json:"attachments,omitempty"`
	Timestamp   string           `json:"timestamp"`
}

type Context struct {
	System    string                     `json:"system,omitempty"`
	ToolState map[string]json.RawMessage `json:"toolState,omitempty"`
	Model     string                     `json:"model,omitempty"`
}

type Conversation struct {
	ID        string    `json:"id"`
	ProjectID string    `json:"projectId"`
	Messages  []Message `json:"messages"`
	Context   Context   `json:"aiContext"`
	CreatedAt string    `json:"createdAt"`
	UpdatedAt string    `json:"updatedAt"`
}

type Attachment struct {
	MediaType string `json:"mediaType"`
	Data      string `json:"data"`
	Filename  string `json:"filename"`
}

type Input struct {
	Message     string       `json:"message"`
	Model       string       `json:"model"`
	Attachments []Attachment `json:"attachments"`
}

type Event struct {
	ai.Event
	Message  string `json:"message,omitempty"`
	ErrorKey string `json:"errorKey,omitempty"`
}

type Emit func(Event) error
