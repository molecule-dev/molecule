// Package aisummary defines provider-independent text summaries.
package aisummary

import (
	"context"
	"errors"

	"github.com/molecule-dev/molecule/go/core/ai"
)

const Category = "ai-summarization"

var ErrInput = errors.New("AI summarization: invalid text or options")

type Format string

const (
	Paragraph Format = "paragraph"
	Bullets   Format = "bullets"
	TLDR      Format = "tldr"
)

type Input struct {
	Text      string `json:"text"`
	MaxLength int    `json:"maxLength,omitempty"`
	MaxWords  int    `json:"maxWords,omitempty"`
	Sentences int    `json:"sentences,omitempty"`
	Attempts  int    `json:"attempts,omitempty"`
	Format    Format `json:"format,omitempty"`
	Focus     string `json:"focus,omitempty"`
	Model     string `json:"model,omitempty"`
	Provider  string `json:"provider,omitempty"`
}

type Result struct {
	Summary   string    `json:"summary"`
	Usage     *ai.Usage `json:"usage,omitempty"`
	WithinCap *bool     `json:"withinCap,omitempty"`
	Attempts  int       `json:"attempts,omitempty"`
}

type Provider interface {
	Name() string
	Summarize(context.Context, Input) (Result, error)
}
