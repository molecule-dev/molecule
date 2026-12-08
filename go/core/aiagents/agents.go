// Package aiagents defines model and tool collaboration contracts.
package aiagents

import (
	"context"
	"encoding/json"
	"errors"
	"strings"

	"github.com/molecule-dev/molecule/go/core/ai"
	"github.com/molecule-dev/molecule/go/infrastructure/bond"
)

const Category = "ai-agents"

var (
	ErrNoProvider = errors.New("AI agents: configure an agent provider")
	ErrAmbiguous  = errors.New("AI agents: multiple providers registered, select one by name")
	ErrInput      = errors.New("AI agents: provide one task or conversation history")
)

type Tool struct {
	Name, Description string
	Schema            json.RawMessage
	Execute           func(context.Context, json.RawMessage) (any, error)
}

type Input struct {
	Task                             string
	Messages                         []ai.Message
	System                           string
	Tools                            []Tool
	MaxSteps                         int
	Model                            string
	MaxTokens                        int
	Provider                         string
	Temperature                      *float64
	OnEvent                          ai.Emit
	Thinking                         *ai.Thinking
	NonStreaming, CachePrompt        bool
	MaxToolResultChars               *int
	FinalSynthesisOnBudgetExhaustion bool
}

func (i Input) Validate() error {
	if hasTask := strings.TrimSpace(i.Task) != ""; hasTask == (len(i.Messages) > 0) || i.MaxSteps < 0 || i.MaxTokens < 0 {
		return ErrInput
	}
	return nil
}

type ToolCall struct {
	ID      string          `json:"id"`
	Name    string          `json:"name"`
	Input   json.RawMessage `json:"input"`
	Result  any             `json:"result"`
	IsError bool            `json:"isError,omitempty"`
}

type Step struct {
	Text      string     `json:"text,omitempty"`
	ToolCalls []ToolCall `json:"toolCalls"`
}

type Result struct {
	Output string   `json:"output"`
	Steps  []Step   `json:"steps"`
	Usage  ai.Usage `json:"usage"`
}

// Provider runs the model with only the tools the application supplied.
type Provider interface {
	Name() string
	Run(context.Context, Input) (Result, error)
}

func SetProvider(registry *bond.Registry, provider Provider) error {
	return bond.Replace(registry, Category, provider)
}

func SetNamedProvider(registry *bond.Registry, name string, provider Provider) error {
	return bond.ReplaceNamed(registry, Category, name, provider)
}

func GetProvider(registry *bond.Registry) (Provider, bool) {
	if registry == nil {
		return nil, false
	}
	return bond.Get[Provider](registry, Category)
}

func GetNamedProvider(registry *bond.Registry, name string) (Provider, bool) {
	if registry == nil {
		return nil, false
	}
	return bond.GetNamed[Provider](registry, Category, name)
}

func NamedProviders(registry *bond.Registry) (map[string]Provider, error) {
	if registry == nil {
		return map[string]Provider{}, nil
	}
	return bond.Named[Provider](registry, Category)
}

func HasProvider(registry *bond.Registry) bool {
	_, ok := GetProvider(registry)
	return ok
}

func HasNamedProvider(registry *bond.Registry, name string) bool {
	_, ok := GetNamedProvider(registry, name)
	return ok
}

func RequireProvider(registry *bond.Registry) (Provider, error) {
	if provider, found := GetProvider(registry); found {
		return provider, nil
	}
	names, err := NamedProviders(registry)
	if err != nil {
		return nil, err
	}
	if len(names) > 1 {
		return nil, ErrAmbiguous
	}
	return nil, ErrNoProvider
}
