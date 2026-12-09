// Package molecule implements the Molecule hosted embeddings service.
package molecule

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"os"
	"slices"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/molecule-dev/molecule/go/bonds/http/nethttp"
	"github.com/molecule-dev/molecule/go/core/embeddings"
	"github.com/molecule-dev/molecule/go/core/httpclient"
	"github.com/molecule-dev/molecule/go/internal/embeddingwire"
	"github.com/molecule-dev/molecule/go/internal/hostedwire"
)

const (
	DefaultServicesURL = "https://api.molecule.dev/api/v1/services"
	MaxInputs          = 256
	MaxCharsPerInput   = 32_000
	MaxTotalChars      = 400_000
)

// Config selects a Molecule hosted project and outbound transport.
type Config struct {
	APIKey                    string `json:"-"`
	ServicesURL, DefaultModel string
	Dimensions                int
	Timeout                   time.Duration
	Client                    httpclient.Client `json:"-"`
}

type Provider struct{ config Config }

var _ embeddings.Provider = (*Provider)(nil)

// ServiceError reports the HTTP status and a recognized stable service error key.
type ServiceError struct {
	Status int
	Key    string
}

func (e *ServiceError) Error() string {
	var description string
	if e.Key != "" {
		description = fmt.Sprintf("molecule embeddings: %s (%d)", e.Key, e.Status)
	} else {
		description = fmt.Sprintf("molecule embeddings: upstream service failed (%d)", e.Status)
	}
	switch e.Status {
	case http.StatusUnauthorized:
		return description + ". Set MOLECULE_API_KEY to an active project key with the broker or broker:embeddings scope."
	case http.StatusPaymentRequired:
		return description + ". Check the hosted project's usage allowance."
	case http.StatusRequestEntityTooLarge:
		return description + ". Split long documents into smaller inputs before embedding."
	case http.StatusTooManyRequests:
		return description + ". The project's request limit has been reached."
	case http.StatusServiceUnavailable:
		return description + ". The hosted service is temporarily unavailable."
	default:
		return description
	}
}

// New resolves hosted embeddings configuration and validates its destination.
func New(config Config) (*Provider, error) {
	configured := strings.TrimRight(os.Getenv("MOLECULE_SERVICES_URL"), "/")
	if config.ServicesURL == "" {
		config.ServicesURL = configured
	}
	if config.ServicesURL == "" {
		config.ServicesURL = DefaultServicesURL
	}
	if config.DefaultModel == "" {
		config.DefaultModel = "text-embedding-3-small"
	}
	if config.Timeout == 0 {
		config.Timeout = time.Minute
	}
	if config.Dimensions < 0 || config.Timeout < 0 {
		return nil, errors.New("molecule embeddings: invalid dimensions or timeout")
	}
	base, err := embeddingwire.BaseURL(config.ServicesURL)
	if err != nil {
		return nil, err
	}
	config.ServicesURL = base
	if config.APIKey == "" && (base == DefaultServicesURL || base == configured) {
		config.APIKey = os.Getenv(apiKeyName)
	}
	if config.Client == nil {
		config.Client, err = nethttp.New(nethttp.Config{BaseURL: base, Timeout: config.Timeout,
			MaxResponseBytes: 16 << 20, RejectRedirects: true})
		if err != nil {
			return nil, err
		}
	}
	return &Provider{config: config}, nil
}

func (Config) String() string        { return "Molecule embeddings configuration" }
func (c Config) GoString() string    { return c.String() }
func (*Provider) String() string     { return "Molecule embeddings provider" }
func (p *Provider) GoString() string { return p.String() }

func (*Provider) Name() string { return "molecule" }

// EmbedQuery returns the vector for one text in the configured project.
func (p *Provider) EmbedQuery(ctx context.Context, text string) ([]float64, error) {
	return embeddings.EmbedQuery(ctx, p, text, embeddings.Options{})
}

// EmbedDocuments returns an embedding for each document in input order.
func (p *Provider) EmbedDocuments(ctx context.Context, texts []string) ([][]float64, error) {
	return embeddings.EmbedDocuments(ctx, p, texts, embeddings.Options{})
}

func (p *Provider) Embed(ctx context.Context, inputs []string, options embeddings.Options) (embeddings.Result, error) {
	if p.config.APIKey == "" {
		return embeddings.Result{}, &ServiceError{Status: http.StatusUnauthorized, Key: "hostedServices.error.tokenInvalid"}
	}
	if p.config.Client == nil {
		return embeddings.Result{}, errors.New("molecule embeddings: configure a provider first")
	}
	model := options.Model
	if model == "" {
		model = p.config.DefaultModel
	}
	dimensions := options.Dimensions
	if dimensions == 0 {
		dimensions = p.config.Dimensions
	}
	if dimensions < 0 {
		return embeddings.Result{}, errors.New("molecule embeddings: dimensions must be positive")
	}
	batches, err := BatchInputs(inputs)
	if err != nil {
		return embeddings.Result{}, err
	}
	result := embeddings.Result{Model: model, Vectors: make([][]float64, 0, len(inputs))}
	expectedDimensions := dimensions
	for _, batch := range batches {
		data, response, err := httpclient.JSON[embeddings.Result](ctx, p.config.Client, httpclient.Request{
			Method: http.MethodPost, URL: p.config.ServicesURL + "/embeddings/embed", Timeout: p.config.Timeout,
			Header: http.Header{"Authorization": {"Bearer " + p.config.APIKey}}, Body: struct {
				Input      []string `json:"input"`
				Model      string   `json:"model"`
				Dimensions int      `json:"dimensions,omitempty"`
			}{batch, model, dimensions},
		})
		if response.Status >= 300 || response.Status > 0 && response.Status < 200 {
			return embeddings.Result{}, serviceError(response)
		}
		if err != nil {
			return embeddings.Result{}, err
		}
		if err := embeddingwire.Vectors(data.Vectors, len(batch), expectedDimensions); err != nil {
			return embeddings.Result{}, err
		}
		expectedDimensions = len(data.Vectors[0])
		result.Vectors = append(result.Vectors, data.Vectors...)
		if data.Model != "" {
			result.Model = data.Model
		}
		result.Usage.PromptTokens += data.Usage.PromptTokens
		result.Usage.TotalTokens += data.Usage.TotalTokens
	}
	return result, ctx.Err()
}

// BatchInputs copies input slices into ordered batches within the service limits.
func BatchInputs(inputs []string) ([][]string, error) {
	batches := make([][]string, 0)
	start, chars := 0, 0
	for index, text := range inputs {
		if !utf8.ValidString(text) {
			return nil, errors.New("molecule embeddings: input must be valid UTF-8")
		}
		length := utf8.RuneCountInString(text)
		for _, character := range text {
			if character > 0xffff {
				length++
			}
		}
		if length > MaxCharsPerInput {
			return nil, &ServiceError{Status: http.StatusRequestEntityTooLarge, Key: "hostedServices.error.inputTooLarge"}
		}
		if index-start >= MaxInputs || chars+length > MaxTotalChars {
			batches = append(batches, slices.Clone(inputs[start:index]))
			start, chars = index, 0
		}
		chars += length
	}
	if start < len(inputs) {
		batches = append(batches, slices.Clone(inputs[start:]))
	}
	return batches, nil
}

func serviceError(response httpclient.Response) error {
	return &ServiceError{Status: response.Status, Key: hostedwire.ErrorKey(response.Body)}
}
