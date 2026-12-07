// Package translation defines provider-neutral text translation.
package translation

import (
	"context"
	"errors"
)

const Category = "ai-translation"

type LanguageType string

const (
	Source LanguageType = "source"
	Target LanguageType = "target"
)

var (
	ErrPlaceholder = errors.New("translation: provider did not preserve all protected values")
	ErrQuota       = errors.New("translation: vendor quota exhausted")
)

// Request contains a batch of texts and optional linguistic preferences.
type Request struct {
	Texts              []string
	TargetLang         string
	SourceLang         string
	Formality          string
	PreserveFormatting *bool
	GlossaryID         string
	TagHandling        string
	Context            string
	ModelType          string
	Protect            []string
}

// Text is the translation and its detected source language.
type Text struct {
	Text               string `json:"text"`
	DetectedSourceLang string `json:"detectedSourceLang"`
}

// Result preserves the order of the input texts.
type Result struct {
	Translations []Text `json:"translations"`
}

// Language identifies a source or target language and optional formality support.
type Language struct {
	Code              string `json:"language"`
	Name              string `json:"name"`
	SupportsFormality *bool  `json:"supportsFormality,omitempty"`
}

// Usage records character counts. Nil Limit denotes an unbounded or unknown quota.
type Usage struct {
	Count int64  `json:"characterCount"`
	Limit *int64 `json:"characterLimit"`
}

// Provider translates a batch and exposes language and usage information.
type Provider interface {
	Name() string
	Translate(context.Context, Request) (Result, error)
	Languages(context.Context, LanguageType) ([]Language, error)
	Usage(context.Context) (Usage, error)
}
