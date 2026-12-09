// Package molecule supplies the application-scoped Molecule hosted classifier.
package molecule

import (
	"context"
	"encoding/base64"
	"errors"
	"fmt"
	"net/http"
	"os"
	"time"
	"unicode/utf16"
	"unicode/utf8"

	"github.com/molecule-dev/molecule/go/bonds/http/nethttp"
	"github.com/molecule-dev/molecule/go/core/httpclient"
	"github.com/molecule-dev/molecule/go/core/moderation"
	"github.com/molecule-dev/molecule/go/core/secrets"
	"github.com/molecule-dev/molecule/go/internal/hostedwire"
)

const (
	MaxTextChars  = 100_000
	MaxImageBytes = 4 << 20
)

type Config = hostedwire.Config

// SecretDefinitions describes the hosted moderation project key.
func SecretDefinitions() []secrets.Definition { return hostedwire.ProjectSecretDefinitions() }

type Classifier struct{ config Config }

var _ moderation.Classifier = (*Classifier)(nil)

type ServiceError struct {
	Status   int
	ErrorKey string
	Cause    error
}

func (e *ServiceError) Error() string {
	if e.ErrorKey != "" {
		return fmt.Sprintf("molecule moderation: %s (HTTP %d)", e.ErrorKey, e.Status)
	}
	return fmt.Sprintf("molecule moderation: request failed (HTTP %d)", e.Status)
}

func (e *ServiceError) Unwrap() error { return e.Cause }

func New(cfg Config) (*Classifier, error) {
	if cfg.ServicesURL == "" {
		cfg.ServicesURL = os.Getenv("MOLECULE_SERVICES_URL")
	}
	if cfg.ServicesURL == "" {
		cfg.ServicesURL = "https://api.molecule.dev/api/v1/services"
	}
	if cfg.Timeout < 0 {
		return nil, errors.New("molecule moderation: timeout must be nonnegative")
	}
	if cfg.Timeout == 0 {
		cfg.Timeout = 30 * time.Second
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
	return &Classifier{cfg}, nil
}

func (*Classifier) Name() string { return "molecule" }

type payload struct {
	Content    string   `json:"content,omitempty"`
	Image      string   `json:"image,omitempty"`
	MIMEType   string   `json:"mimeType,omitempty"`
	Categories []string `json:"categories,omitempty"`
	Threshold  *float64 `json:"threshold,omitempty"`
}

func (p *Classifier) Check(ctx context.Context, content string, options moderation.Options) (moderation.Result, error) {
	if !utf8.ValidString(content) || content == "" {
		return moderation.Result{}, moderation.ErrInput
	}
	chars := 0
	for _, r := range content {
		chars += utf16.RuneLen(r)
		if chars > MaxTextChars {
			return moderation.Result{}, tooLarge()
		}
	}
	return p.request(ctx, "check", payload{Content: content}, options)
}

func (p *Classifier) CheckImage(ctx context.Context, image []byte, options moderation.ImageOptions) (moderation.Result, error) {
	if len(image) > MaxImageBytes {
		return moderation.Result{}, tooLarge()
	}
	mime, err := moderation.ImageMIME(options.MIMEType)
	if err != nil || len(image) == 0 {
		return moderation.Result{}, moderation.ErrInput
	}
	return p.request(ctx, "check-image", payload{Image: base64.StdEncoding.EncodeToString(image), MIMEType: mime}, options.Options)
}

func (p *Classifier) request(ctx context.Context, operation string, input payload, options moderation.Options) (moderation.Result, error) {
	if err := options.Validate(); err != nil {
		return moderation.Result{}, err
	}
	if p.config.APIKey == "" {
		return moderation.Result{}, &ServiceError{Status: 401, ErrorKey: "hostedServices.error.tokenInvalid", Cause: moderation.ErrMissingKey}
	}
	input.Categories, input.Threshold = options.Categories, options.Threshold
	wire, response, err := httpclient.JSON[struct {
		Flagged    *bool                       `json:"flagged"`
		Categories []moderation.CategoryResult `json:"categories"`
		Reasoning  string                      `json:"reasoning"`
	}](ctx, p.config.Client, httpclient.Request{Method: http.MethodPost, URL: p.config.ServicesURL + "/moderation/" + operation,
		Timeout: p.config.Timeout, Header: http.Header{"Authorization": {"Bearer " + p.config.APIKey}}, Body: input})
	if err != nil || response.Status < 200 || response.Status >= 300 || wire.Flagged == nil || wire.Categories == nil {
		if ctx.Err() != nil {
			return moderation.Result{}, ctx.Err()
		}
		return moderation.Result{}, &ServiceError{Status: response.Status, ErrorKey: hostedwire.ErrorKey(response.Body), Cause: moderation.ErrUpstream}
	}
	for _, category := range wire.Categories {
		if category.Category == "" || !moderation.ValidScore(category.Score) {
			return moderation.Result{}, &ServiceError{Status: response.Status, Cause: moderation.ErrUpstream}
		}
	}
	return moderation.Result{Flagged: *wire.Flagged, Categories: wire.Categories, Reasoning: wire.Reasoning}, nil
}

func tooLarge() error {
	return &ServiceError{Status: 413, ErrorKey: "hostedServices.error.inputTooLarge", Cause: moderation.ErrInput}
}
