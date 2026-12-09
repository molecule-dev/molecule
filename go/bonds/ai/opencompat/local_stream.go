package opencompat

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"regexp"
	"slices"
	"strings"
	"unicode/utf16"

	"github.com/molecule-dev/molecule/go/core/ai"
	"github.com/molecule-dev/molecule/go/core/httpclient"
)

const (
	localFailure      = "AI service error. Please try again."
	localOverloaded   = "AI service is temporarily overloaded. Please try again in a moment."
	localRateLimit    = "AI rate limit exceeded. Please try again shortly."
	localErrorKey     = "ai.error.apiError"
	localMaxErrorBody = 16 << 10
)

var (
	errLocalToolLimit  = errors.New("ai: local tool response exceeded its size limit")
	localContextLength = regexp.MustCompile(`(?i)context.*length|maximum context|too many tokens|prompt is too long`)
	localCapacity      = regexp.MustCompile(`(?i)overload|capacity|503|529`)
	localRate          = regexp.MustCompile(`(?i)rate.?limit|429|quota`)
)

type localProblem struct {
	Message string
	Type    string
	Code    string
}

type localCompletion struct {
	chunk
	User           *string
	RequestID      *string    `json:"request_id"`
	CamelRequestID *string    `json:"requestId"`
	Metering       localUsage `json:"usage"`
}

type localUsage struct {
	Input        *int `json:"prompt_tokens"`
	Output       *int `json:"completion_tokens"`
	InputDetails struct {
		Cached *int `json:"cached_tokens"`
	} `json:"prompt_tokens_details"`
	OutputDetails struct {
		Reasoning *int `json:"reasoning_tokens"`
	} `json:"completion_tokens_details"`
}

func (u localUsage) apply(state *ai.Usage) {
	for _, counter := range []struct {
		value *int
		state *int
	}{
		{u.Input, &state.InputTokens},
		{u.Output, &state.OutputTokens},
		{u.InputDetails.Cached, &state.CachedTokens},
		{u.OutputDetails.Reasoning, &state.ReasoningTokens},
	} {
		if counter.value != nil {
			*counter.state = max(0, *counter.value)
		}
	}
}

func (p *Provider) chatLocal(ctx context.Context, input ai.Chat, model string, request httpclient.Request, emit ai.Emit) error {
	var response httpclient.StreamResponse
	err := p.retry(ctx, input, model, func() (int, http.Header, func(), error) {
		reply, err := p.client.Open(ctx, request)
		response = reply
		return reply.Status, reply.Header, func() {
			if reply.Body != nil {
				_ = reply.Body.Close()
			}
		}, err
	})
	if response.Body != nil {
		defer response.Body.Close()
	}
	if ctx.Err() != nil {
		return ctx.Err()
	}
	if err != nil {
		return emit(localError(localFailure))
	}
	if response.Status < 200 || response.Status >= 300 {
		input.ReportHTTPRejection(response.Status)
		message := localStatusMessage(response.Status, response.Body)
		if ctx.Err() != nil {
			return ctx.Err()
		}
		return emit(localError(message))
	}
	if response.Body == nil {
		return emit(ai.Event{Type: "error", Message: "No response body from the local AI endpoint.", ErrorKey: "ai.error.noResponseBody"})
	}

	meta := ai.Meta{
		RequestID: input.RequestID,
		Endpoint:  strings.TrimSuffix(p.cfg.Endpoint, "/chat/completions"),
	}
	meta.TraceID = response.Header.Get("X-Request-Id")
	if meta.TraceID == "" {
		meta.TraceID = response.Header.Get("Request-Id")
	}
	state := localStream{meta: meta, user: input.EndUserID.Value(), tools: make(map[int]*localTool), emit: emit}
	if input.NonStreaming {
		body, err := io.ReadAll(io.LimitReader(response.Body, 16<<20+1))
		if ctx.Err() != nil {
			return ctx.Err()
		}
		var completion localCompletion
		if err != nil || len(body) > 16<<20 || string(body) == "null" || json.Unmarshal(body, &completion) != nil {
			return emit(localError(localFailure))
		}
		return state.complete(completion)
	}
	return state.read(ctx, response.Body)
}

func localError(message string) ai.Event {
	return ai.Event{Type: "error", Message: message, ErrorKey: localErrorKey}
}

func localStatusMessage(status int, source io.Reader) string {
	switch status {
	case http.StatusTooManyRequests:
		return localRateLimit
	case http.StatusUnauthorized, http.StatusForbidden:
		return "AI service configuration error."
	case http.StatusNotFound:
		return "Local AI endpoint or model not found. Is the server running and the model pulled?"
	case http.StatusBadRequest:
		if source != nil {
			body, _ := io.ReadAll(io.LimitReader(source, localMaxErrorBody))
			var reply struct{ Error localProblem }
			detail := string(body)
			if json.Unmarshal(body, &reply) == nil {
				detail = reply.Error.Message
			}
			if localContextLength.MatchString(detail) {
				return "Conversation too long for the model's context window."
			}
		}
		return "AI request was invalid — check the model and request parameters."
	case http.StatusBadGateway, http.StatusServiceUnavailable:
		return localOverloaded
	default:
		return localFailure
	}
}

type localTool struct {
	id, name  string
	arguments strings.Builder
	started   bool
}

type localStream struct {
	meta  ai.Meta
	user  string
	usage ai.Usage
	tools map[int]*localTool
	order []int
	emit  ai.Emit
}

func (s *localStream) read(ctx context.Context, source io.Reader) error {
	bounded := &io.LimitedReader{R: source, N: 32 << 20}
	scanner := bufio.NewScanner(bounded)
	scanner.Buffer(make([]byte, 4096), 1<<20)
	seen := false
	for scanner.Scan() {
		line := scanner.Text()
		data, isData := strings.CutPrefix(line, "data:")
		if !isData {
			if line != "" {
				if err := s.emit(ai.Event{Type: "keep_alive"}); err != nil {
					return err
				}
			}
			continue
		}
		data = strings.TrimSpace(data)
		if data == "[DONE]" {
			seen = true
			break
		}
		var frame localCompletion
		if data == "null" || json.Unmarshal([]byte(data), &frame) != nil {
			if err := s.emit(ai.Event{Type: "keep_alive"}); err != nil {
				return err
			}
			continue
		}
		seen = true
		if message := s.validate(frame); message != "" {
			return s.emit(localError(message))
		}
		if err := s.accept(frame); err != nil {
			if errors.Is(err, errLocalToolLimit) {
				return s.emit(localError(localFailure))
			}
			return err
		}
	}
	if ctx.Err() != nil {
		return ctx.Err()
	}
	if !seen || scanner.Err() != nil || bounded.N == 0 {
		return s.emit(localError(localFailure))
	}
	for _, index := range s.order {
		tool := s.tools[index]
		if err := s.emit(localToolUse(tool.id, tool.name, tool.arguments.String())); err != nil {
			return err
		}
	}
	return s.done()
}

func (s *localStream) validate(frame localCompletion) string {
	request := frame.RequestID
	if request == nil {
		request = frame.CamelRequestID
	}
	if frame.User != nil && s.user != "" && *frame.User != s.user ||
		request != nil && *request != s.meta.RequestID ||
		frame.ID != "" && s.meta.ResponseID != "" && frame.ID != s.meta.ResponseID {
		return localFailure
	}
	if len(frame.Error) == 0 || string(frame.Error) == "null" {
		return ""
	}
	var problem localProblem
	_ = json.Unmarshal(frame.Error, &problem)
	detail := problem.Code + " " + problem.Type + " " + problem.Message
	switch {
	case localCapacity.MatchString(detail):
		return localOverloaded
	case localRate.MatchString(detail):
		return localRateLimit
	default:
		return localFailure
	}
}

func (s *localStream) complete(frame localCompletion) error {
	if message := s.validate(frame); message != "" {
		return s.emit(localError(message))
	}
	s.update(frame)
	if len(frame.Choices) > 0 {
		if message := frame.Choices[0].Message; message != nil {
			if _, err := s.text(message); err != nil {
				return err
			}
			for _, tool := range message.Tools {
				if err := s.emit(localToolUse(tool.ID, tool.Function.Name, tool.Function.Arguments)); err != nil {
					return err
				}
			}
		}
	}
	return s.done()
}

func (s *localStream) update(frame localCompletion) {
	if frame.ID != "" {
		s.meta.ResponseID = frame.ID
	}
	if frame.Model != "" {
		s.meta.Model = frame.Model
	}
	frame.Metering.apply(&s.usage)
}

func (s *localStream) accept(frame localCompletion) error {
	s.update(frame)
	progress := false
	for _, choice := range frame.Choices {
		if choice.Delta == nil {
			continue
		}
		emitted, err := s.text(choice.Delta)
		if err != nil {
			return err
		}
		progress = progress || emitted
		for _, tool := range choice.Delta.Tools {
			emitted, err = s.addTool(tool.Index, tool.ID, tool.Function.Name, tool.Function.Arguments)
			if err != nil {
				return err
			}
			progress = progress || emitted
		}
	}
	if !progress {
		return s.emit(ai.Event{Type: "keep_alive"})
	}
	return nil
}

func (s *localStream) text(part *delta) (bool, error) {
	reasoning := part.ReasoningContent
	if reasoning == "" {
		reasoning = part.Reasoning
	}
	for _, event := range []ai.Event{{Type: "thinking", Content: reasoning}, {Type: "text", Content: part.Content}} {
		if event.Content != "" {
			if err := s.emit(event); err != nil {
				return false, err
			}
		}
	}
	return reasoning != "" || part.Content != "", nil
}

func (s *localStream) addTool(index int, id, name, arguments string) (bool, error) {
	if index < 0 || index >= 64 || len(id) > 1024 || len(name) > 1024 {
		return false, errLocalToolLimit
	}
	tool := s.tools[index]
	if tool == nil {
		tool = &localTool{}
		s.tools[index] = tool
		s.order = append(s.order, index)
	}
	if id != "" {
		tool.id = id
	}
	if name != "" {
		tool.name = name
	}
	progress := false
	if !tool.started && tool.id != "" && tool.name != "" {
		tool.started = true
		if err := s.emit(ai.Event{Type: "tool_use_start", ID: tool.id, Name: tool.name}); err != nil {
			return false, err
		}
		progress = true
	}
	if tool.arguments.Len()+len(arguments) > 1<<20 {
		return false, errLocalToolLimit
	}
	if arguments != "" {
		tool.arguments.WriteString(arguments)
		count := 0
		for _, char := range arguments {
			count += utf16.RuneLen(char)
		}
		return true, s.emit(ai.Event{Type: "tool_input_delta", ID: tool.id, Chars: count, InputDelta: arguments})
	}
	return progress, nil
}

func localToolUse(id, name, args string) ai.Event {
	input := json.RawMessage(args)
	if !json.Valid(input) {
		input = json.RawMessage("{}")
	}
	return ai.Event{Type: "tool_use", ID: id, Name: name, Input: input}
}

func (s *localStream) done() error {
	usage := s.usage
	usage.InputTokens = ai.UncachedInputTokens(usage.InputTokens, usage.CachedTokens, 0)
	return s.emit(ai.Event{Type: "done", Usage: &usage, Provider: &s.meta})
}

func localMessages(input []ai.Message) []ai.Message {
	result := slices.Clone(input)
	for i := range result {
		message := &result[i]
		if message.Role == ai.System && message.Text == nil {
			empty := ""
			message.Text, message.Blocks = &empty, nil
			continue
		}
		message.Blocks = slices.Clone(message.Blocks)
		for j := range message.Blocks {
			part := &message.Blocks[j]
			switch part.Type {
			case "document", "audio", "video":
				media := part.MediaType
				attachment := strings.ToUpper(part.Type[:1]) + part.Type[1:]
				*part = ai.Block{Type: "text", Text: "[" + attachment + " attachment (" + media + ") — not supported by this provider]"}
			}
		}
	}
	return result
}
