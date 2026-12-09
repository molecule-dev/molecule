// Package molecule supplies the Molecule hosted text summarizer.
package molecule

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"os"
	"time"
	"unicode/utf16"
	"unicode/utf8"

	"github.com/molecule-dev/molecule/go/bonds/http/nethttp"
	"github.com/molecule-dev/molecule/go/core/aisummary"
	"github.com/molecule-dev/molecule/go/core/httpclient"
	"github.com/molecule-dev/molecule/go/core/secrets"
	"github.com/molecule-dev/molecule/go/internal/hostedwire"
)

const (
	MaxTextChars  = 100_000
	MaxWords      = 500
	MaxLength     = 1000
	MaxSentences  = 10
	MaxAttempts   = 5
	MaxFocusChars = 2000
)

type Config = hostedwire.Config

// SecretDefinitions describes the hosted summarization project key.
func SecretDefinitions() []secrets.Definition { return hostedwire.ProjectSecretDefinitions() }

type Provider struct{ config Config }

var _ aisummary.Provider = (*Provider)(nil)

var ErrUpstream = errors.New("molecule summarization: invalid upstream response")

type ServiceError struct {
	Status int
	Key    string
	Cause  error
}

func (e *ServiceError) Error() string {
	if e.Key != "" {
		return fmt.Sprintf("molecule summarization: %s (HTTP %d)", e.Key, e.Status)
	}
	return fmt.Sprintf("molecule summarization: failed (HTTP %d)", e.Status)
}

func (e *ServiceError) Unwrap() error { return e.Cause }

func New(cfg Config) (*Provider, error) {
	if cfg.ServicesURL == "" {
		cfg.ServicesURL = os.Getenv("MOLECULE_SERVICES_URL")
	}
	if cfg.ServicesURL == "" {
		cfg.ServicesURL = "https://api.molecule.dev/api/v1/services"
	}
	if cfg.Timeout == 0 {
		cfg.Timeout = time.Minute
	}
	if cfg.Timeout < 0 {
		return nil, errors.New("molecule summarization: timeout must be nonnegative")
	}
	base, err := hostedwire.BaseURL(cfg.ServicesURL)
	if err != nil {
		return nil, err
	}
	cfg.ServicesURL = base
	cfg.APIKey = hostedwire.ProjectKey(cfg.APIKey, base)
	if cfg.Client == nil {
		cfg.Client, err = nethttp.New(nethttp.Config{BaseURL: base, Timeout: cfg.Timeout, MaxResponseBytes: 2 << 20, RejectRedirects: true})
		if err != nil {
			return nil, err
		}
	}
	return &Provider{cfg}, nil
}

func (*Provider) Name() string { return "molecule" }

func (p *Provider) Summarize(ctx context.Context, input aisummary.Input) (aisummary.Result, error) {
	if err := validate(input); err != nil {
		return aisummary.Result{}, err
	}
	if p.config.APIKey == "" {
		return aisummary.Result{}, &ServiceError{Status: 401, Key: "hostedServices.error.tokenInvalid", Cause: ErrUpstream}
	}
	// The hosted service controls its own model and provider selection.
	input.Model, input.Provider = "", ""
	value, response, err := httpclient.JSON[aisummary.Result](ctx, p.config.Client, httpclient.Request{
		Method: http.MethodPost, URL: p.config.ServicesURL + "/summarization/summarize", Timeout: p.config.Timeout,
		Header: http.Header{"Authorization": {"Bearer " + p.config.APIKey}}, Body: input,
	})
	if ctx.Err() != nil {
		return aisummary.Result{}, ctx.Err()
	}
	if err != nil || response.Status < 200 || response.Status > 299 || value.Summary == "" {
		return aisummary.Result{}, &ServiceError{Status: response.Status, Key: hostedwire.ErrorKey(response.Body), Cause: ErrUpstream}
	}
	return value, nil
}

func validate(input aisummary.Input) error {
	if length(input.Text) > MaxTextChars {
		return &ServiceError{Status: 413, Key: "hostedServices.error.inputTooLarge", Cause: aisummary.ErrInput}
	}
	if input.Text == "" || !utf8.ValidString(input.Text) || !utf8.ValidString(input.Focus) || length(input.Focus) > MaxFocusChars ||
		input.MaxWords < 0 || input.MaxWords > MaxWords || input.MaxLength < 0 || input.MaxLength > MaxLength ||
		input.Sentences < 0 || input.Sentences > MaxSentences || input.Attempts < 0 || input.Attempts > MaxAttempts {
		return &ServiceError{Status: 400, Key: "hostedServices.error.invalidInput", Cause: aisummary.ErrInput}
	}
	switch input.Format {
	case "", aisummary.Paragraph, aisummary.Bullets, aisummary.TLDR:
		return nil
	default:
		return &ServiceError{Status: 400, Key: "hostedServices.error.invalidInput", Cause: aisummary.ErrInput}
	}
}

func length(value string) int {
	var units int
	for _, r := range value {
		units += utf16.RuneLen(r)
	}
	return units
}
