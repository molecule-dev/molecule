// Package openai implements OpenAI's text embeddings API.
package openai

import (
	"context"
	"errors"
	"net/http"
	"os"
	"slices"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/http/nethttp"
	"github.com/molecule-dev/molecule/go/core/embeddings"
	"github.com/molecule-dev/molecule/go/core/httpclient"
	"github.com/molecule-dev/molecule/go/internal/embeddingwire"
)

// Config sets authentication, batching, and outbound transport.
type Config struct {
	APIKey, BaseURL, DefaultModel string
	Dimensions, BatchSize         int
	Client                        httpclient.Client
}

type Provider struct{ config Config }

var _ embeddings.Provider = (*Provider)(nil)

// New resolves OpenAI defaults and validates the endpoint before sending requests.
func New(config Config) (*Provider, error) {
	if config.APIKey == "" {
		config.APIKey = os.Getenv("OPENAI_API_KEY")
	}
	if config.BaseURL == "" {
		config.BaseURL = os.Getenv("OPENAI_BASE_URL")
	}
	if config.BaseURL == "" {
		config.BaseURL = "https://api.openai.com"
	}
	if config.DefaultModel == "" {
		config.DefaultModel = "text-embedding-3-small"
	}
	if config.BatchSize == 0 {
		config.BatchSize = 2048
	}
	if config.BatchSize < 1 || config.BatchSize > 2048 || config.Dimensions < 0 {
		return nil, errors.New("openai embeddings: invalid dimensions or batch size")
	}
	base, err := embeddingwire.BaseURL(config.BaseURL)
	if err != nil {
		return nil, err
	}
	config.BaseURL = base
	if config.Client == nil {
		config.Client, err = nethttp.New(nethttp.Config{BaseURL: base, Timeout: 45 * time.Second, MaxResponseBytes: 128 << 20})
		if err != nil {
			return nil, err
		}
	}
	return &Provider{config: config}, nil
}

func (*Provider) Name() string { return "openai" }

type request struct {
	Input      []string `json:"input"`
	Model      string   `json:"model"`
	Encoding   string   `json:"encoding_format"`
	Dimensions int      `json:"dimensions,omitempty"`
}

type response struct {
	Data []struct {
		Index  *int      `json:"index"`
		Vector []float64 `json:"embedding"`
	} `json:"data"`
	Model string `json:"model"`
	Usage struct {
		PromptTokens int `json:"prompt_tokens"`
		TotalTokens  int `json:"total_tokens"`
	} `json:"usage"`
}

func (p *Provider) Embed(ctx context.Context, inputs []string, options embeddings.Options) (embeddings.Result, error) {
	if p.config.Client == nil {
		return embeddings.Result{}, errors.New("openai embeddings: configure a provider first")
	}
	model := options.Model
	if model == "" {
		model = p.config.DefaultModel
	}
	result := embeddings.Result{Model: model, Vectors: make([][]float64, 0, len(inputs))}
	if len(inputs) == 0 {
		return result, ctx.Err()
	}
	if p.config.APIKey == "" {
		return embeddings.Result{}, errors.New("openai embeddings: OPENAI_API_KEY is required")
	}
	dimensions := options.Dimensions
	if dimensions == 0 {
		dimensions = p.config.Dimensions
	}
	if dimensions < 0 {
		return embeddings.Result{}, errors.New("openai embeddings: dimensions must be positive")
	}
	expectedDimensions := dimensions
	for batch := range slices.Chunk(inputs, p.config.BatchSize) {
		data, err := embeddingwire.Post[response](ctx, p.config.Client, httpclient.Request{
			Method: http.MethodPost, URL: p.config.BaseURL + "/v1/embeddings",
			Header: http.Header{"Authorization": {"Bearer " + p.config.APIKey}},
			Body:   request{Input: batch, Model: model, Encoding: "float", Dimensions: dimensions},
		}, 429, 503, 529)
		if err != nil {
			return embeddings.Result{}, err
		}
		vectors := make([][]float64, len(batch))
		for _, entry := range data.Data {
			if entry.Index == nil || *entry.Index < 0 || *entry.Index >= len(vectors) || vectors[*entry.Index] != nil || len(entry.Vector) == 0 {
				return embeddings.Result{}, errors.New("openai embeddings: invalid vector index or payload")
			}
			vectors[*entry.Index] = entry.Vector
		}
		if err := embeddingwire.Vectors(vectors, len(batch), expectedDimensions); err != nil {
			return embeddings.Result{}, err
		}
		expectedDimensions = len(vectors[0])
		result.Vectors = append(result.Vectors, vectors...)
		if data.Model != "" {
			result.Model = data.Model
		}
		result.Usage.PromptTokens += data.Usage.PromptTokens
		result.Usage.TotalTokens += data.Usage.TotalTokens
	}
	return result, nil
}
