// Package deepl implements DeepL translation, languages, and usage.
package deepl

import (
	"context"
	"errors"
	"net/http"
	"net/url"
	"os"
	"slices"
	"strings"
	"time"

	"github.com/molecule-dev/molecule/go/core/httpclient"
	"github.com/molecule-dev/molecule/go/core/secrets"
	"github.com/molecule-dev/molecule/go/core/translation"
	"github.com/molecule-dev/molecule/go/internal/translatewire"
	"github.com/molecule-dev/molecule/go/internal/vendorwire"
)

type Config struct {
	APIKey                                      string `json:"-"`
	BaseURL, DefaultFormality, DefaultModelType string
	Timeout                                     time.Duration
	Client                                      httpclient.Client `json:"-"`
}

func (Config) String() string     { return "DeepL configuration" }
func (c Config) GoString() string { return c.String() }

type Provider struct {
	key, formality, model string
	transport             vendorwire.Transport
}

func (*Provider) String() string     { return "DeepL provider" }
func (p *Provider) GoString() string { return p.String() }

var _ translation.Provider = (*Provider)(nil)

// SecretDefinitions declares the binding for a caller-owned secrets service.
func SecretDefinitions() []secrets.Definition {
	required := true
	return []secrets.Definition{{
		Key:         "DEEPL_API_KEY",
		Required:    &required,
		Description: `DeepL API key — Copy the authentication key from your DeepL account (free keys end with ":fx").`,
		HelpURL:     "https://www.deepl.com/en/your-account/keys",
		Example:     "279a2e9d-...:fx",
	}}
}

func missingKey() error {
	service := secrets.New(nil)
	_ = service.Register(SecretDefinitions()...)
	return errors.Join(errors.New("deepl: DEEPL_API_KEY is required"), service.NotConfigured("DEEPL_API_KEY", "translation"))
}

const (
	proBaseURL  = "https://api.deepl.com"
	freeBaseURL = "https://api-free.deepl.com"
)

func New(config Config) (*Provider, error) {
	deploymentBase := strings.TrimRight(os.Getenv("DEEPL_BASE_URL"), "/")
	explicitBase := strings.TrimRight(config.BaseURL, "/")
	if config.APIKey == "" && config.Client == nil {
		trustedEndpoint := explicitBase == "" ||
			deploymentBase != "" && explicitBase == deploymentBase ||
			explicitBase == proBaseURL || explicitBase == freeBaseURL
		if trustedEndpoint {
			config.APIKey = os.Getenv("DEEPL_API_KEY")
		}
	}
	if strings.ContainsAny(config.APIKey, "\r\n\x00") {
		return nil, errors.New("deepl: invalid API key")
	}
	if explicitBase != "" {
		config.BaseURL = explicitBase
	} else if deploymentBase != "" {
		config.BaseURL = deploymentBase
	} else {
		config.BaseURL = proBaseURL
		if strings.HasSuffix(config.APIKey, ":fx") {
			config.BaseURL = freeBaseURL
		}
	}
	transport, err := vendorwire.NewWithoutRedirects(config.BaseURL, config.Timeout, config.Client)
	if err != nil {
		return nil, err
	}
	return &Provider{config.APIKey, config.DefaultFormality, config.DefaultModelType, transport}, nil
}

func (*Provider) Name() string { return "deepl" }

func call[T any](ctx context.Context, p *Provider, request httpclient.Request) (T, error) {
	if p.key == "" {
		var zero T
		return zero, missingKey()
	}
	request.Header = http.Header{"Authorization": {"DeepL-Auth-Key " + p.key}, "Accept": {"application/json"}}
	value, err := vendorwire.RequestJSON[T](ctx, p.transport, request, 4, func(response httpclient.Response) bool {
		return slices.Contains([]int{429, 500, 502, 503, 504, 529}, response.Status)
	})
	var upstream *vendorwire.Failure
	if errors.As(err, &upstream) && upstream.Status == 456 {
		return value, &vendorwire.Failure{Status: upstream.Status, Cause: translation.ErrQuota}
	}
	return value, err
}

type translationRequest struct {
	Texts              []string `json:"text"`
	Source             string   `json:"source_lang,omitempty"`
	Target             string   `json:"target_lang"`
	Formality          string   `json:"formality,omitempty"`
	PreserveFormatting *bool    `json:"preserve_formatting,omitempty"`
	GlossaryID         string   `json:"glossary_id,omitempty"`
	TagHandling        string   `json:"tag_handling,omitempty"`
	IgnoreTags         []string `json:"ignore_tags,omitempty"`
	Context            string   `json:"context,omitempty"`
	Model              string   `json:"model_type,omitempty"`
}

type translationResponse struct {
	Translations []struct {
		Text   *string
		Source string `json:"detected_source_language"`
	}
}

func (p *Provider) Translate(ctx context.Context, request translation.Request) (translation.Result, error) {
	result := translation.Result{Translations: make([]translation.Text, 0, len(request.Texts))}
	if len(request.Texts) == 0 {
		return result, ctx.Err()
	}
	if strings.TrimSpace(request.TargetLang) == "" || len(request.Context) > 4000 {
		return translation.Result{}, errors.New("deepl: target language is required and context must fit the request limit")
	}
	masker, err := translatewire.NewMasker(request, "deepl")
	if err != nil {
		return translation.Result{}, err
	}
	prepare := masker.Mask
	if !masker.HasProtectedValues() {
		prepare = func(value string) (translatewire.Masked, error) { return translatewire.Masked{Wire: value}, nil }
	}
	batches, err := translatewire.Batch(request.Texts, 50, 96<<10, 0, prepare)
	if err != nil {
		return translation.Result{}, err
	}
	body := translationRequest{Source: request.SourceLang, Target: request.TargetLang, Formality: request.Formality,
		PreserveFormatting: request.PreserveFormatting, GlossaryID: request.GlossaryID, TagHandling: request.TagHandling, Context: request.Context, Model: request.ModelType}
	if body.Formality == "" {
		body.Formality = p.formality
	}
	if body.Formality == "default" {
		body.Formality = ""
	}
	if body.Model == "" {
		body.Model = p.model
	}
	if body.Model == "latency_optimized" {
		body.Model = ""
	}
	if masker.HasProtectedValues() {
		if body.TagHandling == "" {
			body.TagHandling = "xml"
		}
		body.IgnoreTags = []string{"x"}
	}
	for _, batch := range batches {
		body.Texts = make([]string, len(batch))
		for index, text := range batch {
			body.Texts[index] = text.Wire
		}
		data, err := call[translationResponse](ctx, p, httpclient.Request{Method: http.MethodPost, URL: "/v2/translate", Body: body})
		if err != nil {
			return translation.Result{}, err
		}
		if len(data.Translations) != len(batch) {
			return translation.Result{}, errors.New("deepl: upstream returned an incorrect translation count")
		}
		for index, row := range data.Translations {
			if row.Text == nil {
				return translation.Result{}, errors.New("deepl: upstream omitted the translated text")
			}
			text := *row.Text
			if masker.HasProtectedValues() {
				text, err = masker.Restore(text, batch[index])
				if err != nil {
					return translation.Result{}, err
				}
			}
			result.Translations = append(result.Translations, translation.Text{Text: text, DetectedSourceLang: row.Source})
		}
	}
	return result, nil
}

func (p *Provider) Languages(ctx context.Context, kind translation.LanguageType) ([]translation.Language, error) {
	type language struct {
		Language, Name    string
		SupportsFormality *bool `json:"supports_formality"`
	}
	params := make(url.Values)
	if kind != "" {
		if kind != translation.Source && kind != translation.Target {
			return nil, errors.New("deepl: invalid language list type")
		}
		params.Set("type", string(kind))
	}
	data, err := call[[]language](ctx, p, httpclient.Request{Method: http.MethodGet, URL: "/v2/languages", Query: params})
	if err != nil {
		return nil, err
	}
	result := make([]translation.Language, 0, len(data))
	for _, row := range data {
		result = append(result, translation.Language{Code: row.Language, Name: row.Name, SupportsFormality: row.SupportsFormality})
	}
	return result, nil
}

func (p *Provider) Usage(ctx context.Context) (translation.Usage, error) {
	type usage struct {
		Count int64  `json:"character_count"`
		Limit *int64 `json:"character_limit"`
	}
	data, err := call[usage](ctx, p, httpclient.Request{Method: http.MethodGet, URL: "/v2/usage"})
	return translation.Usage{Count: data.Count, Limit: data.Limit}, err
}
