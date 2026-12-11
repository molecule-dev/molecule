package opencompat

import (
	"encoding/json"
	"errors"
	"io"
	"math"
	"slices"
	"strings"

	"github.com/molecule-dev/molecule/go/bonds/ai/internal/sse"
	"github.com/molecule-dev/molecule/go/core/ai"
)

type chunk struct {
	ID, Model, User string
	RequestID       string `json:"request_id"`
	RequestIDAlt    string `json:"requestId"`
	Error           json.RawMessage
	Choices         []struct {
		Index          int
		FinishReason   string `json:"finish_reason"`
		Delta, Message *delta
	}
	Usage     *usage            `json:"usage"`
	WebSearch []json.RawMessage `json:"web_search"`
}

type usage struct {
	PromptTokens     int  `json:"prompt_tokens"`
	CompletionTokens int  `json:"completion_tokens"`
	CacheHits        *int `json:"prompt_cache_hit_tokens"`
	CacheMisses      *int `json:"prompt_cache_miss_tokens"`
	Searches         int  `json:"tool_search"`
	ServerTools      struct {
		Searches *int `json:"tool_search"`
	} `json:"server_tool_use"`
	PromptDetails struct {
		CachedTokens   int  `json:"cached_tokens"`
		Written        int  `json:"cache_creation_tokens"`
		AlibabaCreated *int `json:"cache_creation_input_tokens"`
		AlibabaWritten int  `json:"cache_write_tokens"`
	} `json:"prompt_tokens_details"`
	CompletionDetails struct {
		ReasoningTokens int `json:"reasoning_tokens"`
	} `json:"completion_tokens_details"`
}

func (current usage) normalized() ai.Usage {
	cached := current.PromptDetails.CachedTokens
	if current.CacheHits != nil {
		cached = *current.CacheHits
	}
	input := ai.UncachedInputTokens(current.PromptTokens, cached, current.PromptDetails.Written)
	if current.CacheMisses != nil {
		input = *current.CacheMisses
	}
	searches := current.Searches
	if current.ServerTools.Searches != nil {
		searches = *current.ServerTools.Searches
	}
	return ai.Usage{InputTokens: max(0, input), OutputTokens: max(0, current.CompletionTokens),
		CachedTokens: max(0, cached), CacheCreationTokens: max(0, current.PromptDetails.Written),
		ReasoningTokens: max(0, current.CompletionDetails.ReasoningTokens), WebSearchRequests: max(0, searches)}
}

type delta struct {
	Content          string
	ReasoningContent string `json:"reasoning_content"`
	Reasoning        string
	Tools            []struct {
		Index    int
		ID       string
		Function struct{ Name, Arguments string }
	} `json:"tool_calls"`
}

type toolState struct {
	id, name, arguments strings.Builder
	started             bool
}

type streamState struct {
	meta           ai.Meta
	usage          ai.Usage
	emit           ai.Emit
	tools          map[int]*toolState
	finished, seen bool
	reasoningFirst bool
	checkIdentity  bool
	alibaba        bool
	deepSeek       bool
	zhipu          bool
	searched       bool
	xai            bool
	minimax        bool
	moonshot       bool
	user           string
}

func (s *streamState) read(source io.Reader) error {
	err := sse.Read(source, func(item sse.Entry) (bool, error) {
		if item.Heartbeat {
			return false, s.emit(ai.Event{Type: "keep_alive"})
		}
		terminal, err := s.frame(item.Data)
		if terminal {
			s.finished = true
		}
		return terminal, err
	})
	if err != nil {
		return err
	}
	if !s.finished {
		return ai.ErrIncomplete
	}
	return s.done()
}

func (s *streamState) frame(data string) (bool, error) {
	if data == "[DONE]" {
		if !s.seen || s.deepSeek && !s.finished {
			return false, ai.ErrIncomplete
		}
		return true, nil
	}
	if data == "" {
		return false, s.emit(ai.Event{Type: "keep_alive"})
	}
	var c chunk
	if err := json.Unmarshal([]byte(data), &c); err != nil {
		return false, errors.New("ai: invalid completion frame")
	}
	return false, s.accept(c)
}

func (s *streamState) accept(input chunk) error {
	if s.checkIdentity && (s.user != "" && input.User != "" && input.User != s.user ||
		input.RequestID != "" && input.RequestID != s.meta.RequestID || input.RequestID == "" && input.RequestIDAlt != "" && input.RequestIDAlt != s.meta.RequestID) {
		return ai.ErrProvider
	}
	if len(input.Error) > 0 && string(input.Error) != "null" {
		return ai.ErrProvider
	}
	if input.ID != "" {
		if s.meta.ResponseID != "" && s.meta.ResponseID != input.ID {
			return errors.New("ai: provider response identity changed during stream")
		}
		s.meta.ResponseID = input.ID
	}
	if input.Model != "" {
		s.meta.Model = input.Model
	}
	if s.zhipu && len(input.WebSearch) > 0 {
		s.searched = true
		s.usage.WebSearchRequests = 1
	}
	emitted := false
	emit := func(event ai.Event) error {
		emitted = true
		return s.emit(event)
	}
	for messageIndex, choice := range input.Choices {
		if choice.Index != 0 {
			continue
		}
		s.seen = true
		if choice.FinishReason != "" {
			if s.deepSeek && choice.FinishReason != "stop" && choice.FinishReason != "tool_calls" {
				return ai.ErrIncomplete
			}
			s.finished = true
		}
		part := choice.Delta
		whole := false
		if part == nil {
			part, whole = choice.Message, true
		}
		if part == nil {
			continue
		}
		reasoning := part.ReasoningContent
		if reasoning == "" {
			reasoning = part.Reasoning
		}
		content := []ai.Event{{Type: "text", Content: part.Content}, {Type: "thinking", Content: reasoning}}
		if s.reasoningFirst {
			content[0], content[1] = content[1], content[0]
		}
		for _, event := range content {
			if event.Content == "" {
				continue
			}
			if err := emit(event); err != nil {
				return err
			}
		}
		for toolIndex, partial := range part.Tools {
			index := partial.Index
			if whole {
				index = messageIndex + toolIndex
			}
			if index < 0 || index >= 64 {
				return errors.New("ai: invalid streamed tool index")
			}
			t := s.tools[index]
			if t == nil {
				t = new(toolState)
				s.tools[index] = t
			}
			if t.id.Len()+len(partial.ID) > 1024 || t.name.Len()+len(partial.Function.Name) > 1024 ||
				t.arguments.Len()+len(partial.Function.Arguments) > 1<<20 {
				return errors.New("ai: streamed tool call exceeded size limit")
			}
			t.id.WriteString(partial.ID)
			t.name.WriteString(partial.Function.Name)
			t.arguments.WriteString(partial.Function.Arguments)
			if !t.started && t.id.Len() > 0 && t.name.Len() > 0 {
				t.started = true
				if err := emit(ai.Event{Type: "tool_use_start", ID: t.id.String(), Name: t.name.String()}); err != nil {
					return err
				}
			}
			if t.started && partial.Function.Arguments != "" {
				count := len(partial.Function.Arguments)
				if s.reasoningFirst {
					count = utf16Length(partial.Function.Arguments)
				}
				if err := emit(ai.Event{Type: "tool_input_delta", ID: t.id.String(), Chars: count, InputDelta: partial.Function.Arguments}); err != nil {
					return err
				}
			}
		}
	}
	if input.Usage != nil {
		if s.alibaba {
			written := input.Usage.PromptDetails.AlibabaWritten
			if created := input.Usage.PromptDetails.AlibabaCreated; created != nil {
				written = *created
			}
			input.Usage.PromptDetails.Written = max(0, written)
		}
		s.usage = input.Usage.normalized()
		if s.searched {
			s.usage.WebSearchRequests = 1
		}
		if s.xai && s.usage.ReasoningTokens > 0 {
			metered := s.usage.OutputTokens
			if s.usage.ReasoningTokens > math.MaxInt-metered {
				return ai.ErrProvider
			}
			s.usage.MeteredOutputTokens = &metered
			s.usage.OutputTokens += s.usage.ReasoningTokens
		}
		snapshot := s.usage
		if err := emit(ai.Event{Type: "usage", Usage: &snapshot}); err != nil {
			return err
		}
	}
	if !emitted {
		return s.emit(ai.Event{Type: "keep_alive"})
	}
	return nil
}

func (s *streamState) done() error {
	indices := make([]int, 0, len(s.tools))
	for index := range s.tools {
		indices = append(indices, index)
	}
	slices.Sort(indices)
	for _, index := range indices {
		t := s.tools[index]
		raw := json.RawMessage(t.arguments.String())
		if (s.minimax || s.alibaba || s.moonshot) && !json.Valid(raw) {
			raw = json.RawMessage(`{}`)
		}
		if !t.started || !json.Valid(raw) || s.deepSeek && !strings.HasPrefix(strings.TrimSpace(string(raw)), "{") {
			return ai.ErrIncomplete
		}
		if err := s.emit(ai.Event{Type: "tool_use", ID: t.id.String(), Name: t.name.String(), Input: raw}); err != nil {
			return err
		}
	}
	return s.emit(ai.Event{Type: "done", Usage: &s.usage, Provider: &s.meta})
}
