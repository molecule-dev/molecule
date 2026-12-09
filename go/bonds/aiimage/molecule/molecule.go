// Package molecule supplies the Molecule hosted text-to-image service.
package molecule

import (
	"context"
	"encoding/base64"
	"fmt"
	"net/http"
	"os"
	"strings"
	"time"
	"unicode/utf16"
	"unicode/utf8"

	"github.com/molecule-dev/molecule/go/bonds/http/nethttp"
	"github.com/molecule-dev/molecule/go/core/aiimage"
	"github.com/molecule-dev/molecule/go/core/httpclient"
	"github.com/molecule-dev/molecule/go/core/secrets"
	"github.com/molecule-dev/molecule/go/internal/hostedwire"
)

const (
	DefaultServicesURL = hostedwire.DefaultServicesURL
	MaxPromptChars     = 2000
	MaxImages          = 4
)

type Config = hostedwire.Config

// SecretDefinitions describes the hosted image generation project key.
func SecretDefinitions() []secrets.Definition { return hostedwire.ProjectSecretDefinitions() }

type Provider struct{ config Config }

var _ aiimage.Provider = (*Provider)(nil)

type ServiceError struct {
	Status int
	Key    string
	Cause  error
}

func (e *ServiceError) Error() string {
	if e.Key == "" {
		return fmt.Sprintf("molecule image generation: HTTP %d", e.Status)
	}
	return fmt.Sprintf("molecule image generation: %s (HTTP %d)", e.Key, e.Status)
}

func (e *ServiceError) Unwrap() error { return e.Cause }

func New(cfg Config) (*Provider, error) {
	if cfg.ServicesURL == "" {
		cfg.ServicesURL = os.Getenv("MOLECULE_SERVICES_URL")
	}
	if cfg.ServicesURL == "" {
		cfg.ServicesURL = DefaultServicesURL
	}
	if cfg.Timeout == 0 {
		cfg.Timeout = 2 * time.Minute
	}
	if cfg.Timeout < 0 {
		return nil, aiimage.ErrInput
	}
	base, err := hostedwire.BaseURL(cfg.ServicesURL)
	if err != nil {
		return nil, err
	}
	cfg.ServicesURL = base
	cfg.APIKey = hostedwire.ProjectKey(cfg.APIKey, base)
	if cfg.Client == nil {
		cfg.Client, err = nethttp.New(nethttp.Config{BaseURL: base, Timeout: cfg.Timeout, MaxResponseBytes: 64 << 20, RejectRedirects: true})
		if err != nil {
			return nil, err
		}
	}
	return &Provider{cfg}, nil
}

func (*Provider) Name() string { return "molecule" }

func (p *Provider) Generate(ctx context.Context, input aiimage.Generate) (aiimage.Result, error) {
	if err := validate(input); err != nil {
		return aiimage.Result{}, err
	}
	if p.config.APIKey == "" {
		return aiimage.Result{}, &ServiceError{Status: http.StatusUnauthorized, Key: "hostedServices.error.tokenInvalid", Cause: aiimage.ErrCredentials}
	}
	body := struct {
		Prompt  string `json:"prompt"`
		Model   string `json:"model,omitempty"`
		N       int    `json:"n,omitempty"`
		Size    string `json:"size,omitempty"`
		Quality string `json:"quality,omitempty"`
	}{input.Prompt, input.Model, input.N, input.Size, input.Quality}
	value, response, err := httpclient.JSON[aiimage.Result](ctx, p.config.Client, httpclient.Request{
		Method: http.MethodPost, URL: p.config.ServicesURL + "/image-generation/generate", Timeout: p.config.Timeout,
		Header: http.Header{"Authorization": {"Bearer " + p.config.APIKey}, "Accept": {"application/json"}}, Body: body,
	})
	if ctx.Err() != nil {
		return aiimage.Result{}, ctx.Err()
	}
	if response.Status < 200 || response.Status > 299 {
		return aiimage.Result{}, &ServiceError{Status: response.Status, Key: hostedwire.ErrorKey(response.Body), Cause: aiimage.ErrUpstream}
	}
	if err != nil || len(value.Images) == 0 || len(value.Images) > MaxImages || value.Model == "" {
		return aiimage.Result{}, &ServiceError{Status: http.StatusBadGateway, Cause: aiimage.ErrNoImages}
	}
	for i, img := range value.Images {
		if img.Base64 == "" || len(img.Base64) > base64.StdEncoding.EncodedLen(20<<20) {
			return aiimage.Result{}, &ServiceError{Status: http.StatusBadGateway, Cause: aiimage.ErrNoImages}
		}
		value.Images[i] = aiimage.Generated{Base64: img.Base64, RevisedPrompt: img.RevisedPrompt, Seed: img.Seed}
	}
	return value, nil
}

func validate(input aiimage.Generate) error {
	var units int
	for _, r := range input.Prompt {
		units += utf16.RuneLen(r)
		if units > MaxPromptChars {
			return &ServiceError{Status: http.StatusRequestEntityTooLarge, Key: "hostedServices.error.inputTooLarge", Cause: aiimage.ErrInput}
		}
	}
	if !utf8.ValidString(input.Prompt) || strings.TrimSpace(input.Prompt) == "" || input.N < 0 || input.N > MaxImages ||
		!allowed(input.Model, "gpt-image-1.5", "gpt-image-1", "gpt-image-1-mini") ||
		!allowed(input.Size, "1024x1024", "1024x1536", "1536x1024") || !allowed(input.Quality, "low", "medium", "high") {
		return &ServiceError{Status: http.StatusBadRequest, Key: "hostedServices.error.invalidInput", Cause: aiimage.ErrInput}
	}
	return nil
}

func allowed(value string, choices ...string) bool {
	if value == "" {
		return true
	}
	for _, choice := range choices {
		if value == choice {
			return true
		}
	}
	return false
}
