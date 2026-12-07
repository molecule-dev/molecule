// Package molecule implements the Molecule hosted embeddings service.
package molecule

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"os"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/molecule-dev/molecule/go/bonds/http/nethttp"
	"github.com/molecule-dev/molecule/go/core/embeddings"
	"github.com/molecule-dev/molecule/go/core/httpclient"
	"github.com/molecule-dev/molecule/go/internal/embeddingwire"
)

const (
	maxInputs     = 256
	maxInputChars = 32_000
	maxBatchChars = 400_000
)

// Config selects a Molecule hosted project and outbound transport.
type Config struct {
	APIKey, ServicesURL, DefaultModel string
	Dimensions                        int
	Timeout                           time.Duration
	Client                            httpclient.Client
}

type Provider struct{ config Config }

var _ embeddings.Provider = (*Provider)(nil)

// ServiceError reports the HTTP status and a recognized stable service error key.
type ServiceError struct {
	Status int
	Key    string
}

func (e *ServiceError) Error() string {
	if e.Key != "" {
		return fmt.Sprintf("molecule embeddings: %s (%d)", e.Key, e.Status)
	}
	return fmt.Sprintf("molecule embeddings: upstream service failed (%d)", e.Status)
}

// New resolves hosted embeddings configuration and validates its destination.
func New(config Config) (*Provider, error) {
	if config.APIKey == "" {
		config.APIKey = os.Getenv("MOLECULE_API_KEY")
	}
	if config.ServicesURL == "" {
		config.ServicesURL = os.Getenv("MOLECULE_SERVICES_URL")
	}
	if config.ServicesURL == "" {
		config.ServicesURL = "https://api.molecule.dev/api/v1/services"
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
	if config.Client == nil {
		config.Client, err = nethttp.New(nethttp.Config{BaseURL: base, Timeout: config.Timeout, MaxResponseBytes: 16 << 20})
		if err != nil {
			return nil, err
		}
	}
	return &Provider{config: config}, nil
}

func (*Provider) Name() string { return "molecule" }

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
	batches, err := batchInputs(inputs)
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

func batchInputs(inputs []string) ([][]string, error) {
	var batches [][]string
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
		if length > maxInputChars {
			return nil, &ServiceError{Status: http.StatusRequestEntityTooLarge, Key: "hostedServices.error.inputTooLarge"}
		}
		if index-start >= maxInputs || chars+length > maxBatchChars {
			batches = append(batches, inputs[start:index])
			start, chars = index, 0
		}
		chars += length
	}
	if start < len(inputs) {
		batches = append(batches, inputs[start:])
	}
	return batches, nil
}

func serviceError(response httpclient.Response) error {
	var payload struct {
		Key string `json:"errorKey"`
	}
	_ = json.Unmarshal(response.Body, &payload)
	key := payload.Key
	if len(key) > 90 || !(strings.HasPrefix(key, "broker.error.") || strings.HasPrefix(key, "hostedServices.error.")) ||
		strings.IndexFunc(key, func(c rune) bool { return !(c == '.' || c >= 'A' && c <= 'Z' || c >= 'a' && c <= 'z') }) >= 0 {
		key = ""
	}
	return &ServiceError{Status: response.Status, Key: key}
}
