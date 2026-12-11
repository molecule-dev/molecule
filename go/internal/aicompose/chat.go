// Package aicompose collects typed Go chat events for AI-backed capabilities.
package aicompose

import (
	"context"
	"encoding/json"
	"errors"
	"regexp"
	"strings"

	"github.com/molecule-dev/molecule/go/core/ai"
	"github.com/molecule-dev/molecule/go/infrastructure/bond"
)

var (
	ErrProvider = errors.New("AI composition: provider is unavailable")
	ErrResponse = errors.New("AI composition: provider returned an unusable response")
)

const limit = 2 << 20

var modelErrorKey = regexp.MustCompile(`^ai\.error\.[A-Za-z][A-Za-z0-9.]{0,95}$`)

// ModelError preserves a translation key from a failed chat event.
type ModelError struct{ ErrorKey string }

func (*ModelError) Error() string { return ErrResponse.Error() }
func (*ModelError) Unwrap() error { return ErrResponse }

type Source struct {
	Registry *bond.Registry
	Chat     ai.Provider
	Provider string
}

func (source Source) Resolve(selected string) (ai.Provider, error) {
	if source.Chat != nil {
		return source.Chat, nil
	}
	if source.Registry == nil {
		return nil, ErrProvider
	}
	if selected == "" {
		selected = source.Provider
	}
	if selected != "" {
		if provider, ok := bond.GetNamed[ai.Provider](source.Registry, ai.Category, selected); ok {
			return provider, nil
		}
	} else if provider, ok := bond.Get[ai.Provider](source.Registry, ai.Category); ok {
		return provider, nil
	}
	return nil, ErrProvider
}

func Message(role ai.Role, text string) ai.Message { return ai.Message{Role: role, Text: &text} }

func Complete(ctx context.Context, provider ai.Provider, input ai.Chat) (string, *ai.Usage, error) {
	input.NonStreaming = true
	var text strings.Builder
	var usage *ai.Usage
	var failure *ModelError
	done := false
	err := provider.Chat(ctx, input, func(event ai.Event) error {
		if err := ctx.Err(); err != nil {
			return err
		}
		if done {
			return ErrResponse
		}
		switch event.Type {
		case "text":
			if len(event.Content) > limit-text.Len() {
				return ErrResponse
			}
			text.WriteString(event.Content)
		case "usage", "done":
			done = event.Type == "done"
			if event.Usage != nil {
				value := *event.Usage
				if usage != nil && value.OutputTokens < usage.OutputTokens {
					value.OutputTokens = usage.OutputTokens
				}
				usage = &value
			}
		case "error":
			failure = &ModelError{}
			if modelErrorKey.MatchString(event.ErrorKey) {
				failure.ErrorKey = event.ErrorKey
			}
			return ErrResponse
		}
		return nil
	})
	if ctx.Err() != nil {
		return "", nil, ctx.Err()
	}
	if failure != nil {
		return "", nil, failure
	}
	if err != nil || !done {
		return "", nil, ErrResponse
	}
	return text.String(), usage, nil
}

func Object(raw string, target any) error {
	return decode(raw, '{', target)
}

func Array(raw string, target any) error {
	return decode(raw, '[', target)
}

func decode(raw string, opening byte, target any) error {
	raw = strings.TrimSpace(raw)
	if _, fence, found := strings.Cut(raw, "```"); found {
		if content, _, closed := strings.Cut(fence, "```"); closed {
			raw = content
		}
	}
	open := strings.IndexByte(raw, opening)
	if open < 0 || len(raw)-open > limit {
		return ErrResponse
	}
	if err := json.NewDecoder(strings.NewReader(raw[open:])).Decode(target); err != nil {
		return ErrResponse
	}
	return nil
}
