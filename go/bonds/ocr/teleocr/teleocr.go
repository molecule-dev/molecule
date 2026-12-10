// Package teleocr implements the TeleOCR text-recognition task over a chat bond.
package teleocr

import (
	"context"
	"errors"
	"fmt"
	"os"

	"github.com/molecule-dev/molecule/go/bonds/ocr/internal/vision"
	"github.com/molecule-dev/molecule/go/core/ai"
	"github.com/molecule-dev/molecule/go/core/ocr"
	"github.com/molecule-dev/molecule/go/infrastructure/bond"
	"github.com/molecule-dev/molecule/go/internal/aicompose"
)

const (
	DefaultModel        = "StarDoc-AI/TeleOCR"
	DefaultOutputTokens = 4096
	SystemPrompt        = "You are a helpful assistant."
	TextPrompt          = "Please output the text content from the image."
	TablePrompt         = "This is the image of a table. Please output the table in OTSL format."
	FormulaPrompt       = "Please write out the expression of the formula in the image using LaTeX format."
	CodePrompt          = "The image contains a code snippet, please output the parsing result."
	LayoutPrompt        = "Analyze the image layout."
	DistortedLayout     = "\nMulti-point Layout Segmentation Analysis."
	ScientificFigure    = "This is a scientific figure. Please extract the table implied by this figure."
	LayoutImageSize     = 1036
)

type TruncatedError struct {
	PartialText string
	MaxTokens   int
}

type ModelError struct{ ErrorKey string }

func (*ModelError) Error() string { return "TeleOCR model error" }
func (*ModelError) Unwrap() error { return aicompose.ErrResponse }

func (e *TruncatedError) Error() string {
	return fmt.Sprintf("TeleOCR output reached the %d-token limit; the transcription is truncated.", e.MaxTokens)
}

type Config struct {
	Registry        *bond.Registry
	AI              ai.Provider
	Provider, Model string
	MaxOutputTokens int
}

type Provider struct{ config Config }

var _ ocr.Provider = (*Provider)(nil)

func New(config Config) *Provider { return &Provider{config: config} }

func (*Provider) Name() string { return "teleocr" }

func (p *Provider) Recognize(ctx context.Context, input ocr.Input, _ ocr.Options) (ocr.Result, error) {
	model := p.config.Model
	if model == "" {
		model = os.Getenv("TELEOCR_MODEL")
		if model == "" {
			model = DefaultModel
		}
	}
	tokens := p.config.MaxOutputTokens
	if tokens == 0 {
		tokens = DefaultOutputTokens
	}
	zero := 0.0
	text, usage, err := vision.Recognize(ctx, aicompose.Source{Registry: p.config.Registry, Chat: p.config.AI, Provider: p.config.Provider},
		ai.Chat{Model: model, Temperature: &zero, MaxTokens: tokens}, input, SystemPrompt, TextPrompt)
	if err != nil {
		var modelFailure *aicompose.ModelError
		if errors.As(err, &modelFailure) {
			return ocr.Result{}, &ModelError{ErrorKey: modelFailure.ErrorKey}
		}
		return ocr.Result{}, err
	}
	if usage != nil && usage.OutputTokens >= tokens {
		return ocr.Result{}, &TruncatedError{PartialText: text, MaxTokens: tokens}
	}
	return ocr.SinglePage(text, nil), nil
}
