// Package embeddings defines provider-neutral text and multimodal embeddings.
package embeddings

import (
	"context"
	"errors"
	"fmt"
	"slices"

	"github.com/molecule-dev/molecule/go/infrastructure/bond"
)

const Category = "ai-embeddings"

var (
	ErrUnbonded = errors.New("AI embeddings provider is not configured")
	ErrResponse = errors.New("embeddings: provider returned an invalid result")
)

// Config contains common settings available to provider implementations.
type Config struct {
	APIKey       string
	DefaultModel string
	BaseURL      string
}

type Task string

const (
	Search            Task = "search"
	QuestionAnswering Task = "question-answering"
	FactChecking      Task = "fact-checking"
	CodeRetrieval     Task = "code-retrieval"
	Classification    Task = "classification"
	Clustering        Task = "clustering"
	Similarity        Task = "similarity"
)

type InputType string

const (
	QueryInput    InputType = "query"
	DocumentInput InputType = "document"
)

type Modality string

const (
	Text  Modality = "text"
	Image Modality = "image"
	Audio Modality = "audio"
	Video Modality = "video"
)

// Options select a model, its output dimensions, and instruction context.
type Options struct {
	Model      string
	Dimensions int
	Task       Task
	InputType  InputType
}

// Usage reports tokens from the upstream provider when its API supplies them.
type Usage struct {
	PromptTokens int `json:"promptTokens"`
	TotalTokens  int `json:"totalTokens"`
}

// Result contains one vector per input, in input order.
type Result struct {
	Vectors [][]float64 `json:"embeddings"`
	Model   string      `json:"model"`
	Usage   Usage       `json:"usage"`
}

// Media contains bytes or a remote file URI and its MIME type.
type Media struct {
	Bytes    []byte
	URI      string
	MIMEType string
}

// Content is a single embedding input that can combine media with text.
type Content struct {
	Text                string
	Image, Audio, Video *Media
	// TextPresent distinguishes explicit empty text from a media-only input.
	TextPresent bool `json:"-"`
}

// Provider generates text vectors. Pass QueryInput or DocumentInput for
// models that distinguish search queries from documents.
type Provider interface {
	Name() string
	Embed(context.Context, []string, Options) (Result, error)
}

// MultimodalProvider advertises the content kinds it accepts.
type MultimodalProvider interface {
	Provider
	Modalities() []Modality
	EmbedContent(context.Context, []Content, Options) (Result, error)
}

func SetProvider(registry *bond.Registry, provider Provider) error {
	return bond.Replace(registry, Category, provider)
}

func GetProvider(registry *bond.Registry) (Provider, bool) {
	return bond.GetSingleton[Provider](registry, Category)
}

func HasProvider(registry *bond.Registry) bool {
	_, found := GetProvider(registry)
	return found
}

func RequireProvider(registry *bond.Registry) (Provider, error) {
	provider, err := bond.RequireSingleton[Provider](registry, Category)
	if err != nil {
		return nil, fmt.Errorf("%w: %w", ErrUnbonded, err)
	}
	return provider, nil
}

// Modalities reports the media that the provider explicitly supports.
func Modalities(provider Provider) []Modality {
	if multimedia, ok := provider.(MultimodalProvider); ok {
		if modes := multimedia.Modalities(); len(modes) > 0 {
			return slices.Clone(modes)
		}
	}
	return []Modality{Text}
}

// EmbedQuery requests the query side of an embedding model.
func EmbedQuery(ctx context.Context, provider Provider, text string, options Options) ([]float64, error) {
	options.InputType = QueryInput
	vectors, err := embed(ctx, provider, []string{text}, options)
	if err != nil {
		return nil, err
	}
	return vectors[0], nil
}

// EmbedDocuments returns one embedding for each input, in input order.
func EmbedDocuments(ctx context.Context, provider Provider, texts []string, options Options) ([][]float64, error) {
	options.InputType = DocumentInput
	return embed(ctx, provider, texts, options)
}

func embed(ctx context.Context, provider Provider, texts []string, options Options) ([][]float64, error) {
	if provider == nil {
		return nil, ErrUnbonded
	}
	result, err := provider.Embed(ctx, texts, options)
	if err != nil {
		return nil, err
	}
	if len(result.Vectors) != len(texts) {
		return nil, ErrResponse
	}
	for _, vector := range result.Vectors {
		if len(vector) == 0 || options.Dimensions > 0 && len(vector) != options.Dimensions {
			return nil, ErrResponse
		}
	}
	return result.Vectors, nil
}
