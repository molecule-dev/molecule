package opencompat

import (
	"encoding/json"
	"errors"
	"io"
	"unicode/utf16"

	"github.com/molecule-dev/molecule/go/bonds/ai/internal/sse"
	"github.com/molecule-dev/molecule/go/core/ai"
)

type responsesUsage struct {
	Input  int `json:"input_tokens"`
	Output int `json:"output_tokens"`
	Prompt struct {
		Cached  int `json:"cached_tokens"`
		Written int `json:"cache_write_tokens"`
	} `json:"input_tokens_details"`
	Completion struct {
		Reasoning int `json:"reasoning_tokens"`
	} `json:"output_tokens_details"`
	ServerTools struct {
		WebSearchCalls int `json:"web_search_calls"`
	} `json:"server_side_tool_usage_details"`
	AlibabaTools struct {
		WebSearch struct{ Count *int } `json:"web_search"`
	} `json:"x_tools"`
}

type responsesEnvelope struct {
	ID, Model, User, Status string
	SafetyID                string `json:"safety_identifier"`
	RequestID               string `json:"request_id"`
	Output                  []json.RawMessage
	Usage                   responsesUsage
	Metadata                struct {
		RequestID string `json:"mol_request_id"`
	}
	ToolUsage struct {
		WebSearch struct {
			Requests *int `json:"num_requests"`
		} `json:"web_search"`
	} `json:"tool_usage"`
	Error *struct{}
}

type responsesItem struct {
	Type, ID, Name, Arguments string
	CallID                    string `json:"call_id"`
	Content                   []struct{ Type, Text string }
	Summary                   []struct{ Type, Text string }
}

type responsesFrame struct {
	Type, Delta string
	RequestID   string `json:"request_id"`
	LegacyID    string `json:"requestId"`
	ItemID      string `json:"item_id"`
	Item        json.RawMessage
	Response    responsesEnvelope
}

type responsesState struct {
	meta         ai.Meta
	emit         ai.Emit
	model        string
	user         string
	calls        map[string]responsesItem
	completed    map[string]struct{}
	replay       []json.RawMessage
	replaySize   int
	searches     int
	replayPrefix string
	provider     string
	reportSearch bool
}

func newResponsesState(input ai.Chat, model string, meta ai.Meta, emit ai.Emit, provider string) *responsesState {
	return &responsesState{meta: meta, emit: emit, model: model, user: input.EndUserID.Value(), replayPrefix: replayPrefixFor(provider),
		provider: provider, reportSearch: len(input.ServerTools) > 0,
		calls: make(map[string]responsesItem), completed: make(map[string]struct{})}
}

func (s *responsesState) checkIdentity(response responsesEnvelope, requestID string) error {
	if requestID == "" {
		requestID = response.RequestID
	}
	if s.provider == "minimax" && response.Metadata.RequestID != "" && response.Metadata.RequestID != s.meta.RequestID {
		return ai.ErrProvider
	}
	if requestID != "" && requestID != s.meta.RequestID ||
		s.user != "" && (response.User != "" && response.User != s.user || response.SafetyID != "" && response.SafetyID != s.user) ||
		s.meta.ResponseID != "" && response.ID != "" && response.ID != s.meta.ResponseID {
		return ai.ErrProvider
	}
	if response.ID != "" {
		s.meta.ResponseID = response.ID
	}
	if response.Model != "" {
		s.meta.Model = response.Model
	}
	return nil
}

func (s *responsesState) complete(response responsesEnvelope) error {
	if response.Error != nil || response.Status == "failed" || response.Status == "cancelled" {
		return ai.ErrProvider
	}
	if response.Status != "completed" && response.Status != "incomplete" {
		return ai.ErrIncomplete
	}
	if err := s.checkIdentity(response, ""); err != nil {
		return err
	}
	for _, raw := range response.Output {
		var item responsesItem
		if err := json.Unmarshal(raw, &item); err != nil {
			return ai.ErrProvider
		}
		switch item.Type {
		case "message":
			for _, text := range item.Content {
				if text.Type == "output_text" && text.Text != "" {
					if err := s.emit(ai.Event{Type: "text", Content: text.Text}); err != nil {
						return err
					}
				}
			}
		case "reasoning":
			if s.provider == "alibaba" {
				for _, part := range item.Summary {
					if part.Type == "summary_text" && part.Text != "" {
						if err := s.emit(ai.Event{Type: "thinking", Content: part.Text}); err != nil {
							return err
						}
					}
				}
			} else if s.provider == "minimax" {
				for _, part := range item.Content {
					if part.Type == "reasoning_text" && part.Text != "" {
						if err := s.emit(ai.Event{Type: "thinking", Content: part.Text}); err != nil {
							return err
						}
					}
				}
			}
			if err := s.finishItem(item, raw); err != nil {
				return err
			}
		case "web_search_call":
			if s.provider != "xai" && (s.provider != "moonshot" || s.reportSearch) {
				s.searches++
			}
			fallthrough
		default:
			if err := s.finishItem(item, raw); err != nil {
				return err
			}
		}
	}
	return s.done(response)
}

func (s *responsesState) read(source io.Reader) error {
	completed := false
	err := sse.Read(source, func(entry sse.Entry) (bool, error) {
		if entry.Heartbeat || entry.Data == "" {
			return false, s.emit(ai.Event{Type: "keep_alive"})
		}
		var frame responsesFrame
		if err := json.Unmarshal([]byte(entry.Data), &frame); err != nil {
			return false, errors.New("ai: invalid Responses event")
		}
		if frame.RequestID == "" {
			frame.RequestID = frame.LegacyID
		}
		if err := s.checkIdentity(frame.Response, frame.RequestID); err != nil {
			return false, err
		}
		var err error
		completed, err = s.accept(frame)
		return completed, err
	})
	if err != nil {
		return err
	}
	if !completed {
		return ai.ErrIncomplete
	}
	return nil
}

func (s *responsesState) accept(frame responsesFrame) (bool, error) {
	switch frame.Type {
	case "response.output_text.delta":
		if frame.Delta != "" {
			return false, s.emit(ai.Event{Type: "text", Content: frame.Delta})
		}
	case "response.reasoning_text.delta":
		if (s.provider == "alibaba" || s.provider == "minimax") && frame.Delta != "" {
			return false, s.emit(ai.Event{Type: "thinking", Content: frame.Delta})
		}
	case "response.reasoning_summary_text.delta":
		if s.provider == "moonshot" && frame.Delta != "" {
			return false, s.emit(ai.Event{Type: "thinking", Content: frame.Delta})
		}
	case "response.output_item.added", "response.output_item.done":
		var item responsesItem
		if err := json.Unmarshal(frame.Item, &item); err != nil {
			return false, ai.ErrProvider
		}
		if frame.Type == "response.output_item.done" {
			return false, s.finishItem(item, frame.Item)
		}
		if item.Type == "web_search_call" && s.provider != "xai" {
			if (s.provider == "alibaba" || s.provider == "moonshot") && !s.reportSearch {
				return false, nil
			}
			s.searches++
			return false, s.emit(ai.Event{Type: "usage", Usage: &ai.Usage{WebSearchRequests: s.searches}})
		}
		if item.Type == "function_call" {
			if item.ID == "" || item.CallID == "" || item.Name == "" || len(s.calls) >= 64 || s.calls[item.ID].ID != "" {
				return false, ai.ErrProvider
			}
			s.calls[item.ID] = item
			return false, s.emit(ai.Event{Type: "tool_use_start", ID: item.CallID, Name: item.Name})
		}
	case "response.function_call_arguments.delta":
		if call, ok := s.calls[frame.ItemID]; ok && frame.Delta != "" {
			return false, s.emit(ai.Event{Type: "tool_input_delta", ID: call.CallID, Chars: utf16Length(frame.Delta), InputDelta: frame.Delta})
		}
	case "response.completed", "response.incomplete":
		if len(s.calls) > 0 {
			return false, ai.ErrIncomplete
		}
		return true, s.done(frame.Response)
	case "response.failed", "error":
		return false, ai.ErrProvider
	}
	return false, s.emit(ai.Event{Type: "keep_alive"})
}

func utf16Length(value string) int {
	count := 0
	for _, char := range value {
		count += utf16.RuneLen(char)
	}
	return count
}

func (s *responsesState) finishItem(item responsesItem, raw json.RawMessage) error {
	switch item.Type {
	case "web_search_call", "reasoning":
		if s.replayPrefix == "" {
			return nil
		}
		if s.replaySize+len(raw) > 1<<20 {
			return errors.New("ai: reasoning replay exceeded size limit")
		}
		s.replay = append(s.replay, raw)
		s.replaySize += len(raw)
	case "function_call":
		pending, found := s.calls[item.ID]
		_, duplicate := s.completed[item.CallID]
		args := item.Arguments
		if len(args) > 1<<20 {
			return ai.ErrProvider
		}
		if (s.provider == "alibaba" || s.provider == "minimax" || s.provider == "moonshot") && !json.Valid([]byte(args)) {
			args = "{}"
		}
		if item.CallID == "" || item.Name == "" || !json.Valid([]byte(args)) ||
			duplicate || len(s.completed) >= 64 || found && (item.CallID != pending.CallID || item.Name != pending.Name) {
			return ai.ErrProvider
		}
		delete(s.calls, item.ID)
		s.completed[item.CallID] = struct{}{}
		var signature string
		if len(s.replay) > 0 {
			encoded, err := json.Marshal(replayItems{Model: s.model, Items: s.replay})
			if err != nil {
				return ai.ErrProvider
			}
			s.replay, s.replaySize = nil, 0
			signature = s.replayPrefix + string(encoded)
		}
		return s.emit(ai.Event{Type: "tool_use", ID: item.CallID, Name: item.Name,
			Input: json.RawMessage(args), Signature: signature})
	}
	return nil
}

func (s *responsesState) done(response responsesEnvelope) error {
	current := response.Usage
	cached, written := max(0, current.Prompt.Cached), max(0, current.Prompt.Written)
	searches := s.searches
	switch s.provider {
	case "xai":
		searches = max(0, current.ServerTools.WebSearchCalls)
	case "moonshot":
		if !s.reportSearch {
			searches = 0
		}
	case "alibaba":
		if !s.reportSearch {
			searches = 0
		} else if count := response.ToolUsage.WebSearch.Requests; count != nil {
			searches = max(0, *count)
		} else if count := current.AlibabaTools.WebSearch.Count; count != nil {
			searches = max(0, *count)
		}
	}
	usage := ai.Usage{InputTokens: ai.UncachedInputTokens(current.Input, cached, written), OutputTokens: max(0, current.Output),
		CachedTokens: cached, CacheCreationTokens: written, ReasoningTokens: max(0, current.Completion.Reasoning), WebSearchRequests: searches}
	if err := s.emit(ai.Event{Type: "usage", Usage: &usage}); err != nil {
		return err
	}
	return s.emit(ai.Event{Type: "done", Usage: &usage, Provider: &s.meta})
}
