// Package molecule supplies the Molecule hosted text-to-image service.
package molecule

import (
	"context"
	"encoding/base64"
	"errors"
	"fmt"
	"net/http"
	"strings"
	"time"
	"unicode/utf16"
	"unicode/utf8"

	"github.com/molecule-dev/molecule/go/core/aiimage"
	"github.com/molecule-dev/molecule/go/core/secrets"
	"github.com/molecule-dev/molecule/go/internal/hostedwire"
	"github.com/molecule-dev/molecule/go/utilities/validation"
)

const (
	DefaultServicesURL = hostedwire.DefaultServicesURL
	MaxPromptChars     = 2000
	MaxImages          = 4
)

type Config = hostedwire.Config

// SecretDefinitions describes the hosted image generation project key.
func SecretDefinitions() []secrets.Definition { return hostedwire.ProjectSecretDefinitions() }

type Provider struct{ client hostedwire.Client }

var _ aiimage.Provider = (*Provider)(nil)

type ServiceError struct {
	Status     int
	Key        string
	Cause      error
	RetryAfter *time.Duration
}

func (e *ServiceError) Error() string {
	if e.Key == "" {
		return fmt.Sprintf("molecule image generation: HTTP %d", e.Status)
	}
	return fmt.Sprintf("molecule image generation: %s (HTTP %d)", e.Key, e.Status)
}

func (e *ServiceError) Unwrap() error { return e.Cause }

var publicErrorKeys = []string{
	"hostedServices.error.contentFlagged",
	"hostedServices.error.invalidInput",
	"hostedServices.error.inputTooLarge",
	"hostedServices.error.tokenInvalid",
	"hostedServices.error.invalidResponse",
	"hostedServices.error.upstreamFailed",
	"hostedServices.error.allowance",
	"broker.error.capacityPaused",
	"broker.error.budgetExceeded",
	"broker.error.rateLimited",
	"broker.error.disabled",
	"broker.error.scopeInsufficient",
}

func New(cfg Config) (*Provider, error) {
	if cfg.Timeout == 0 {
		cfg.Timeout = 2 * time.Minute
	}
	if cfg.Timeout < 0 {
		return nil, aiimage.ErrInput
	}
	client, err := hostedwire.NewClient(cfg, 64<<20)
	if err != nil {
		return nil, err
	}
	return &Provider{client}, nil
}

func (*Provider) Name() string { return "molecule" }

func (p *Provider) Generate(ctx context.Context, input aiimage.Generate) (aiimage.Result, error) {
	if err := validate(input); err != nil {
		return aiimage.Result{}, err
	}
	if !p.client.HasProjectKey() {
		return aiimage.Result{}, &ServiceError{Status: http.StatusUnauthorized, Key: "hostedServices.error.tokenInvalid", Cause: aiimage.ErrCredentials}
	}
	body := struct {
		Prompt  string `json:"prompt"`
		Model   string `json:"model,omitempty"`
		N       int    `json:"n,omitempty"`
		Size    string `json:"size,omitempty"`
		Quality string `json:"quality,omitempty"`
	}{input.Prompt, input.Model, input.N, input.Size, input.Quality}
	value, err := hostedwire.PostWithKnownErrors[aiimage.Result](ctx, p.client, "/image-generation/generate", body, publicErrorKeys...)
	if err != nil {
		var failure *hostedwire.ServiceError
		if errors.As(err, &failure) {
			err = &ServiceError{Status: failure.Status, Key: failure.Key, RetryAfter: failure.RetryAfter, Cause: aiimage.ErrUpstream}
		}
		return aiimage.Result{}, err
	}
	if len(value.Images) == 0 || len(value.Images) > MaxImages || value.Model == "" {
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
	if !utf8.ValidString(input.Prompt) || strings.TrimFunc(input.Prompt, validation.JavaScriptWhitespace) == "" || input.N < 0 || input.N > MaxImages ||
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
