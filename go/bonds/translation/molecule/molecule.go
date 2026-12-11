// Package molecule supplies Molecule's hosted translation service.
package molecule

import (
	"context"
	"encoding/json"
	"net/http"
	"strings"
	"sync/atomic"
	"time"

	"github.com/molecule-dev/molecule/go/core/secrets"
	"github.com/molecule-dev/molecule/go/core/translation"
	"github.com/molecule-dev/molecule/go/internal/hostedwire"
	"github.com/molecule-dev/molecule/go/internal/translatewire"
)

type Config = hostedwire.Config

// SecretDefinitions describes the hosted translation project key.
func SecretDefinitions() []secrets.Definition { return hostedwire.ProjectSecretDefinitions() }

type Provider struct {
	client hostedwire.Client
	usage  atomic.Int64
}

type ServiceError = hostedwire.ServiceError

var _ translation.Provider = (*Provider)(nil)

func New(config Config) (*Provider, error) {
	if config.Timeout == 0 {
		config.Timeout = 2 * time.Minute
	}
	client, err := hostedwire.NewClient(config, 2<<20)
	if err != nil {
		return nil, err
	}
	return &Provider{client: client}, nil
}

func (*Provider) Name() string { return "molecule" }

type hostedRequest struct {
	Text       []string `json:"text"`
	TargetLang string   `json:"targetLang"`
	SourceLang string   `json:"sourceLang,omitempty"`
	Protect    []string `json:"protect,omitempty"`
	Context    string   `json:"context,omitempty"`
}

type hostedResult struct {
	Translations []struct {
		Text               *string `json:"text"`
		DetectedSourceLang string  `json:"detectedSourceLang"`
	} `json:"translations"`
}

func (p *Provider) Translate(ctx context.Context, request translation.Request) (translation.Result, error) {
	if err := ctx.Err(); err != nil {
		return translation.Result{}, err
	}
	if !p.client.HasProjectKey() {
		return translation.Result{}, &ServiceError{Status: http.StatusUnauthorized, Key: "aiTranslationMolecule.error.missingKey"}
	}
	if strings.TrimSpace(request.TargetLang) == "" || len(request.Texts) > 512 || len(request.Protect) > 256 {
		return translation.Result{}, &ServiceError{Status: http.StatusBadRequest, Key: "hostedServices.error.invalidInput"}
	}
	wire := hostedRequest{Text: request.Texts, TargetLang: request.TargetLang, SourceLang: request.SourceLang, Protect: request.Protect, Context: request.Context}
	if wire.Text == nil {
		wire.Text = []string{}
	}
	encoded, err := json.Marshal(wire)
	if err != nil || len(encoded) > 1<<20 {
		return translation.Result{}, &ServiceError{Status: http.StatusRequestEntityTooLarge, Key: "hostedServices.error.inputTooLarge"}
	}
	data, err := hostedwire.Post[hostedResult](ctx, p.client, "/translation/translate", json.RawMessage(encoded))
	if err != nil {
		return translation.Result{}, err
	}
	if data.Translations == nil || len(data.Translations) != len(request.Texts) {
		return translation.Result{}, &ServiceError{Status: http.StatusBadGateway}
	}
	result := translation.Result{Translations: make([]translation.Text, len(data.Translations))}
	var units int64
	for i, value := range data.Translations {
		if value.Text == nil {
			return translation.Result{}, &ServiceError{Status: http.StatusBadGateway}
		}
		for _, literal := range request.Protect {
			if literal == "" {
				continue
			}
			if original := strings.Count(request.Texts[i], literal); original > 0 && strings.Count(*value.Text, literal) != original {
				return translation.Result{}, translation.ErrPlaceholder
			}
		}
		result.Translations[i] = translation.Text{Text: *value.Text, DetectedSourceLang: value.DetectedSourceLang}
		units += translatewire.UTF16Units(request.Texts[i])
	}
	p.usage.Add(units)
	return result, nil
}

func (*Provider) Languages(ctx context.Context, _ translation.LanguageType) ([]translation.Language, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	return translatewire.ModelLanguages(), nil
}

func (p *Provider) Usage(ctx context.Context) (translation.Usage, error) {
	if err := ctx.Err(); err != nil {
		return translation.Usage{}, err
	}
	return translation.Usage{Count: p.usage.Load()}, nil
}
