// Package ocr defines the application-scoped image transcription contract.
package ocr

import (
	"context"
	"errors"

	"github.com/molecule-dev/molecule/go/infrastructure/bond"
)

const Category = "ocr"

var (
	ErrProvider = errors.New("OCR: configure an image recognition provider")
	ErrInput    = errors.New("OCR: invalid image or recognition options")
	ErrFailed   = errors.New("OCR: recognition failed")
)

type Input struct {
	Data     []byte
	MIMEType string
}

type Options struct {
	Language string
}

type Page struct {
	PageNumber int      `json:"pageNumber"`
	Text       string   `json:"text"`
	Confidence *float64 `json:"confidence,omitempty"`
}

type Result struct {
	Text  string `json:"text"`
	Pages []Page `json:"pages"`
}

type Provider interface {
	Name() string
	Recognize(context.Context, Input, Options) (Result, error)
}

type Disposable interface {
	Dispose() error
}

func SetProvider(registry *bond.Registry, provider Provider) error {
	return bond.Replace(registry, Category, provider)
}

func GetProvider(registry *bond.Registry) (Provider, bool) {
	if registry == nil {
		return nil, false
	}
	return bond.Get[Provider](registry, Category)
}

func HasProvider(registry *bond.Registry) bool {
	_, present := GetProvider(registry)
	return present
}

func RequireProvider(registry *bond.Registry) (Provider, error) {
	if provider, exists := GetProvider(registry); exists {
		return provider, nil
	}
	return nil, ErrProvider
}

func SinglePage(text string, confidence *float64) Result {
	return Result{Text: text, Pages: []Page{{PageNumber: 1, Text: text, Confidence: confidence}}}
}
