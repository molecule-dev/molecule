// Package molecule supplies the Molecule hosted text summarizer.
package molecule

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"time"
	"unicode/utf16"
	"unicode/utf8"

	"github.com/molecule-dev/molecule/go/core/aisummary"
	"github.com/molecule-dev/molecule/go/core/secrets"
	"github.com/molecule-dev/molecule/go/internal/hostedwire"
)

const (
	DefaultServicesURL = hostedwire.DefaultServicesURL
	MaxTextChars       = 100_000
	MaxWords           = 500
	MaxLength          = 1000
	MaxSentences       = 10
	MaxAttempts        = 5
	MaxFocusChars      = 2000
)

type Config = hostedwire.Config

// SecretDefinitions describes the hosted summarization project key.
func SecretDefinitions() []secrets.Definition { return hostedwire.ProjectSecretDefinitions() }

type Provider struct{ client hostedwire.Client }

var _ aisummary.Provider = (*Provider)(nil)

var ErrUpstream = errors.New("molecule summarization: invalid upstream response")

type ServiceError struct {
	Status     int
	Key        string
	RetryAfter *time.Duration
	Cause      error
	message    string
}

func (e *ServiceError) Error() string {
	if e.message != "" {
		return e.message
	}
	if hint, ok := refusalMessages[e.Status]; ok {
		return hint
	}
	return fmt.Sprintf("The hosted summarization service returned HTTP %d.", e.Status)
}

func (e *ServiceError) Unwrap() error { return e.Cause }

var refusalMessages = map[int]string{
	401: "Check MOLECULE_API_KEY and its broker or broker:ai-summarization scope.",
	402: "The project's included summarization allowance is exhausted.",
	413: "Summarization input exceeds the 100,000 character limit.",
	429: "The project is making too many requests. Retry after the rate limit.",
	503: "The summarization service is temporarily unavailable.",
}

var publicErrorKeys = []string{
	"hostedServices.error.invalidInput",
	"hostedServices.error.inputTooLarge",
	"hostedServices.error.tokenInvalid",
	"hostedServices.error.invalidResponse",
	"hostedServices.error.allowance",
	"broker.error.budgetExceeded",
	"broker.error.rateLimited",
	"broker.error.disabled",
	"broker.error.scopeInsufficient",
}

func New(cfg Config) (*Provider, error) {
	if cfg.Timeout < 0 {
		return nil, errors.New("molecule summarization: timeout must be nonnegative")
	}
	client, err := hostedwire.NewClient(cfg, 8<<20)
	if err != nil {
		return nil, err
	}
	return &Provider{client}, nil
}

func (*Provider) Name() string { return "molecule" }

func (p *Provider) Summarize(ctx context.Context, input aisummary.Input) (aisummary.Result, error) {
	if err := validate(input); err != nil {
		return aisummary.Result{}, err
	}
	if !p.client.HasProjectKey() {
		return aisummary.Result{}, &ServiceError{Status: http.StatusUnauthorized, Key: "hostedServices.error.tokenInvalid", Cause: ErrUpstream,
			message: "Set MOLECULE_API_KEY to use hosted summarization."}
	}
	// The hosted service controls its own model and provider selection.
	input.Model, input.Provider = "", ""
	raw, err := hostedwire.PostWithKnownErrors[json.RawMessage](ctx, p.client, "/summarization/summarize", input, publicErrorKeys...)
	if err != nil {
		var failure *hostedwire.ServiceError
		if errors.As(err, &failure) {
			err = &ServiceError{Status: failure.Status, Key: failure.Key, RetryAfter: failure.RetryAfter, Cause: ErrUpstream}
		}
		return aisummary.Result{}, err
	}
	var fields map[string]json.RawMessage
	if json.Unmarshal(raw, &fields) != nil || fields == nil {
		return aisummary.Result{}, &ServiceError{Status: http.StatusBadGateway, Key: "hostedServices.error.upstreamFailed", Cause: ErrUpstream,
			message: "The hosted summarization response must be an object."}
	}
	var summary *string
	if json.Unmarshal(fields["summary"], &summary) != nil || summary == nil {
		return aisummary.Result{}, &ServiceError{Status: http.StatusBadGateway, Key: "hostedServices.error.invalidResponse", Cause: ErrUpstream,
			message: "The service returned no summary text."}
	}
	result := aisummary.Result{Summary: *summary}
	for _, field := range []struct {
		key    string
		target any
	}{{"usage", &result.Usage}, {"withinCap", &result.WithinCap}, {"attempts", &result.Attempts}} {
		if encoded := fields[field.key]; encoded != nil && json.Unmarshal(encoded, field.target) != nil {
			return aisummary.Result{}, &ServiceError{Status: http.StatusBadGateway, Key: "hostedServices.error.invalidResponse", Cause: ErrUpstream}
		}
	}
	return result, nil
}

func validate(input aisummary.Input) error {
	if input.Text == "" || !utf8.ValidString(input.Text) {
		return invalidInput(`"text" must be non-empty text.`)
	}
	if size := length(input.Text); size > MaxTextChars {
		return &ServiceError{Status: http.StatusRequestEntityTooLarge, Key: "hostedServices.error.inputTooLarge", Cause: aisummary.ErrInput,
			message: fmt.Sprintf("The text is %d characters; the limit is %d. %s", size, MaxTextChars, refusalMessages[413])}
	}
	for _, bound := range []struct {
		name       string
		value, max int
	}{{"maxWords", input.MaxWords, MaxWords}, {"maxLength", input.MaxLength, MaxLength},
		{"sentences", input.Sentences, MaxSentences}, {"attempts", input.Attempts, MaxAttempts}} {
		if bound.value < 0 || bound.value > bound.max {
			return invalidInput(fmt.Sprintf("%q must be between 1 and %d.", bound.name, bound.max))
		}
	}
	if !utf8.ValidString(input.Focus) || length(input.Focus) > MaxFocusChars {
		return invalidInput(`"focus" must be text of up to 2000 characters.`)
	}
	switch input.Format {
	case "", aisummary.Paragraph, aisummary.Bullets, aisummary.TLDR:
		return nil
	default:
		return invalidInput(`"format" must be one of: paragraph, bullets, tldr.`)
	}
}

func invalidInput(message string) *ServiceError {
	return &ServiceError{Status: http.StatusBadRequest, Key: "hostedServices.error.invalidInput", Cause: aisummary.ErrInput, message: message}
}

func length(value string) int {
	var units int
	for _, r := range value {
		units += utf16.RuneLen(r)
	}
	return units
}
