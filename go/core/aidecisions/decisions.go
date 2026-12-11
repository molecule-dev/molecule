// Package aidecisions defines typed probabilistic questions about shared state.
package aidecisions

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"slices"
	"strings"

	"github.com/molecule-dev/molecule/go/infrastructure/bond"
)

const Category = "ai-decisions"

var (
	ErrProvider = errors.New("AI decisions: configure a provider")
	ErrInput    = errors.New("AI decisions: invalid request")
	ErrImages   = errors.New("AI decisions: this provider cannot answer from the supplied images")
	ErrResponse = errors.New("AI decisions: provider returned an invalid answer")
)

// ProviderError describes a decision request refused by the upstream service.
type ProviderError struct {
	Status int
	Cause  error
}

func (e *ProviderError) Error() string {
	return fmt.Sprintf("AI decisions: upstream request failed (HTTP %d)", e.Status)
}

func (e *ProviderError) StatusCode() int { return e.Status }
func (e *ProviderError) Unwrap() error   { return e.Cause }

type Kind string

const (
	KindChoice Kind = "choice"
	KindScore  Kind = "score"
	KindYesNo  Kind = "yesNo"
)

type Option struct {
	Label       string
	Description string
}

// Question contains one choice, ordered scale, or yes/no criterion set.
type Question struct {
	kind         Kind
	instructions string
	options      []Option
	levels       []string
	yes, no      string
}

func Choice(instructions string, options ...Option) Question {
	return Question{kind: KindChoice, instructions: instructions, options: slices.Clone(options)}
}

func Score(instructions string, levels ...string) Question {
	return Question{kind: KindScore, instructions: instructions, levels: slices.Clone(levels)}
}

func YesNo(instructions, yes, no string) Question {
	return Question{kind: KindYesNo, instructions: instructions, yes: yes, no: no}
}

func (q Question) Kind() Kind                      { return q.kind }
func (q Question) Instructions() string            { return q.instructions }
func (q Question) Options() []Option               { return slices.Clone(q.options) }
func (q Question) Levels() []string                { return slices.Clone(q.levels) }
func (q Question) YesNoCriteria() (yes, no string) { return q.yes, q.no }

func (q Question) Valid() bool {
	if strings.TrimSpace(q.instructions) == "" {
		return false
	}
	switch q.kind {
	case KindChoice:
		if len(q.options) == 0 {
			return false
		}
		seen := make(map[string]bool, len(q.options))
		for _, option := range q.options {
			if strings.TrimSpace(option.Label) == "" || seen[option.Label] {
				return false
			}
			seen[option.Label] = true
		}
		return true
	case KindScore:
		return len(q.levels) != 0
	case KindYesNo:
		return true
	default:
		return false
	}
}

func (q Question) MarshalJSON() ([]byte, error) {
	if !q.Valid() {
		return nil, ErrInput
	}
	var criteria any
	switch q.kind {
	case KindChoice:
		values := make(map[string]string, len(q.options))
		for _, option := range q.options {
			values[option.Label] = option.Description
		}
		criteria = values
	case KindScore:
		criteria = q.levels
	case KindYesNo:
		values := make(map[string]string, 2)
		if q.yes != "" {
			values["yes"] = q.yes
		}
		if q.no != "" {
			values["no"] = q.no
		}
		if len(values) != 0 {
			criteria = values
		}
	}
	return json.Marshal(struct {
		Kind         Kind   `json:"type"`
		Instructions string `json:"instructions"`
		Criteria     any    `json:"criteria,omitempty"`
	}{q.kind, q.instructions, criteria})
}

type Image struct {
	MIMEType string `json:"mimeType"`
	Data     []byte `json:"data"`
}

type Input struct {
	State         json.RawMessage     `json:"state"`
	Questions     map[string]Question `json:"questions"`
	Images        []Image             `json:"images,omitempty"`
	Model         string              `json:"model,omitempty"`
	MinConfidence *float64            `json:"minConfidence,omitempty"`
}

func TextState(value string) json.RawMessage {
	encoded, _ := json.Marshal(value)
	return encoded
}

func JSONState(value any) (json.RawMessage, error) {
	encoded, err := json.Marshal(value)
	if err != nil || len(encoded) == 0 || !bytes.ContainsRune([]byte{'[', '{'}, rune(encoded[0])) {
		return nil, ErrInput
	}
	return encoded, nil
}

func (input Input) Validate() error {
	state := bytes.TrimSpace(input.State)
	if len(state) == 0 || !json.Valid(state) || !bytes.ContainsRune([]byte{'"', '{', '['}, rune(state[0])) || len(input.Questions) == 0 {
		return ErrInput
	}
	if input.MinConfidence != nil && (math.IsNaN(*input.MinConfidence) || *input.MinConfidence < 0 || *input.MinConfidence > 1) {
		return ErrInput
	}
	for id, question := range input.Questions {
		if id == "" || !question.Valid() {
			return ErrInput
		}
	}
	return nil
}

type AnswerBase struct {
	Confidence    float64 `json:"confidence"`
	LowConfidence *bool   `json:"lowConfidence,omitempty"`
}

type Answer interface {
	Kind() Kind
}

type ChoiceAnswer struct {
	AnswerBase
	Type          Kind               `json:"type"`
	Choice        string             `json:"choice"`
	Probabilities map[string]float64 `json:"probabilities"`
}

func (ChoiceAnswer) Kind() Kind { return KindChoice }

type ScoreAnswer struct {
	AnswerBase
	Type          Kind      `json:"type"`
	Score         float64   `json:"score"`
	Level         int       `json:"level"`
	Probabilities []float64 `json:"probabilities"`
}

func (ScoreAnswer) Kind() Kind { return KindScore }

type YesNoAnswer struct {
	AnswerBase
	Type        Kind    `json:"type"`
	Probability float64 `json:"probability"`
	Answer      bool    `json:"answer"`
}

func (YesNoAnswer) Kind() Kind { return KindYesNo }

type Usage struct {
	InputTokens  int `json:"inputTokens"`
	OutputTokens int `json:"outputTokens"`
}

type Result struct {
	Answers map[string]Answer `json:"answers"`
	Model   string            `json:"model,omitempty"`
	Usage   *Usage            `json:"usage,omitempty"`
}

type Provider interface {
	Name() string
	Decide(context.Context, Input) (Result, error)
}

func SetProvider(registry *bond.Registry, provider Provider) error {
	return bond.Replace(registry, Category, provider)
}

func SetNamedProvider(registry *bond.Registry, name string, provider Provider) error {
	return bond.ReplaceNamedWithDefault(registry, Category, name, provider)
}

func GetProvider(registry *bond.Registry) (Provider, bool) {
	return bond.Get[Provider](registry, Category)
}

func GetNamedProvider(registry *bond.Registry, name string) (Provider, bool) {
	return bond.GetNamed[Provider](registry, Category, name)
}

func AllProviders(registry *bond.Registry) (map[string]Provider, error) {
	return bond.Named[Provider](registry, Category)
}

func HasProvider(registry *bond.Registry, name string) bool {
	if name != "" {
		_, ok := GetNamedProvider(registry, name)
		return ok
	}
	_, ok := GetProvider(registry)
	return ok
}

func RequireProvider(registry *bond.Registry) (Provider, error) {
	if provider, ok := GetProvider(registry); ok {
		return provider, nil
	}
	return nil, ErrProvider
}
