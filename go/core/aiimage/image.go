// Package aiimage defines image-generation and optional editing capabilities.
package aiimage

import (
	"context"
	"errors"
)

const Category = "ai-image-generation"

var (
	ErrInput       = errors.New("AI image: invalid request")
	ErrCredentials = errors.New("AI image: provider credentials are required")
	ErrUpstream    = errors.New("AI image: upstream request failed")
	ErrNoImages    = errors.New("AI image: provider produced no usable images")
)

type ResponseFormat string

type OutputFormat string

const (
	URL    ResponseFormat = "url"
	Base64 ResponseFormat = "base64"
	PNG    OutputFormat   = "png"
	JPEG   OutputFormat   = "jpeg"
	WebP   OutputFormat   = "webp"
)

type Generate struct {
	Prompt         string         `json:"prompt"`
	Model          string         `json:"model,omitempty"`
	N              int            `json:"n,omitempty"`
	Size           string         `json:"size,omitempty"`
	Quality        string         `json:"quality,omitempty"`
	Style          string         `json:"style,omitempty"`
	ResponseFormat ResponseFormat `json:"responseFormat,omitempty"`
}

type GenerateDetailed struct {
	Prompt, NegativePrompt, Model string
	Width, Height, Count, Steps   int
	Seed                          *int64
	GuidanceScale                 *float64
	OutputFormat                  OutputFormat
	AspectRatio, StylePreset      string
}

// Reference contains exactly one representation of an input image.
type Reference struct {
	Data   []byte
	Base64 string
	URL    string
}

type Edit struct {
	Image          Reference
	Images         []Reference
	Mask           *Reference
	Prompt, Model  string
	N              int
	Size           string
	ResponseFormat ResponseFormat
}

type Transform struct {
	GenerateDetailed
	Image    Reference
	Strength *float64
}

type Upscale struct {
	Image         Reference
	Width, Height int
	Factor        float64
	Prompt        string
	OutputFormat  OutputFormat
}

type Generated struct {
	URL           string `json:"url,omitempty"`
	Base64        string `json:"base64,omitempty"`
	RevisedPrompt string `json:"revisedPrompt,omitempty"`
	Data          []byte `json:"data,omitempty"`
	MIMEType      string `json:"mimeType,omitempty"`
	Seed          *int64 `json:"seed,omitempty"`
}

type Result struct {
	Images []Generated `json:"images"`
	Model  string      `json:"model"`
}

type Provider interface {
	Name() string
	Generate(context.Context, Generate) (Result, error)
}

type DetailedProvider interface {
	GenerateImage(context.Context, GenerateDetailed) (Result, error)
}

type Editor interface {
	Edit(context.Context, Edit) (Result, error)
}

type Transformer interface {
	ImageToImage(context.Context, Transform) (Result, error)
}

type Upscaler interface {
	Upscale(context.Context, Upscale) (Result, error)
}
