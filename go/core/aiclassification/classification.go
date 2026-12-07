// Package aiclassification defines typed zero-shot scoring against a candidate set.
package aiclassification

import (
	"context"
	"errors"

	"github.com/molecule-dev/molecule/go/core/ai"
)

const Category = "ai-classification"

var ErrInput = errors.New("AI classification: valid text and candidate labels are required")

type Input struct {
	Text         string   `json:"text"`
	Labels       []string `json:"labels"`
	MultiLabel   bool     `json:"multiLabel,omitempty"`
	Instructions string   `json:"instructions,omitempty"`
	Model        string   `json:"model,omitempty"`
	Provider     string   `json:"provider,omitempty"`
}

type LabelScore struct {
	Label string  `json:"label"`
	Score float64 `json:"score"`
}

type Result struct {
	Labels []LabelScore `json:"labels"`
	Top    string       `json:"top"`
	Usage  *ai.Usage    `json:"usage,omitempty"`
}

type Provider interface {
	Name() string
	Classify(context.Context, Input) (Result, error)
}
