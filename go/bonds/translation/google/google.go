// Package google implements Google Cloud Translation v2.
package google

import (
	"context"
	"errors"
	"net/http"
	"net/url"
	"os"
	"regexp"
	"slices"
	"strings"
	"sync/atomic"
	"time"

	"github.com/molecule-dev/molecule/go/core/httpclient"
	"github.com/molecule-dev/molecule/go/core/secrets"
	"github.com/molecule-dev/molecule/go/core/translation"
	"github.com/molecule-dev/molecule/go/internal/translatewire"
	"github.com/molecule-dev/molecule/go/internal/vendorwire"
)

type Config struct {
	APIKey  string `json:"-"`
	BaseURL string
	Timeout time.Duration
	Client  httpclient.Client `json:"-"`
}

func (Config) String() string     { return "Google Cloud Translation configuration" }
func (c Config) GoString() string { return c.String() }

type Provider struct {
	key       string
	transport vendorwire.Transport
	sent      atomic.Int64
}

func (*Provider) String() string     { return "Google Cloud Translation provider" }
func (p *Provider) GoString() string { return p.String() }

var _ translation.Provider = (*Provider)(nil)
var rateLimit = regexp.MustCompile(`(?i)rate ?limit`)

// SecretDefinitions declares the binding for a caller-owned secrets service.
func SecretDefinitions() []secrets.Definition {
	return []secrets.Definition{{Key: "GOOGLE_TRANSLATE_API_KEY",
		Description: "Google Cloud Translation API key. Create an API key in a Google Cloud project with the Cloud Translation API enabled.",
		HelpURL:     "https://console.cloud.google.com/apis/credentials"}}
}

func New(config Config) (*Provider, error) {
	if config.APIKey == "" {
		config.APIKey = os.Getenv("GOOGLE_TRANSLATE_API_KEY")
	}
	if config.BaseURL == "" {
		config.BaseURL = os.Getenv("GOOGLE_TRANSLATE_BASE_URL")
	}
	if config.BaseURL == "" {
		config.BaseURL = "https://translation.googleapis.com"
	}
	transport, err := vendorwire.NewWithoutRedirects(config.BaseURL, config.Timeout, config.Client)
	if err != nil {
		return nil, err
	}
	return &Provider{key: config.APIKey, transport: transport}, nil
}

func (*Provider) Name() string { return "google" }

func call[T any](ctx context.Context, p *Provider, request httpclient.Request) (T, error) {
	if p.key == "" {
		var zero T
		return zero, errors.New("google translation: GOOGLE_TRANSLATE_API_KEY is required")
	}
	request.Header = make(http.Header)
	request.Header.Set("X-Goog-Api-Key", p.key)
	request.Header.Set("Accept", "application/json")
	return vendorwire.RequestJSON[T](ctx, p.transport, request, 6, func(response httpclient.Response) bool {
		return slices.Contains([]int{429, 500, 502, 503, 504}, response.Status) || response.Status == 403 && rateLimit.Match(response.Body)
	})
}

type translateRequest struct {
	Text   []string `json:"q"`
	Target string   `json:"target"`
	Source string   `json:"source,omitempty"`
	Format string   `json:"format"`
}

type translationResponse struct {
	Data struct {
		Translations []struct {
			TranslatedText         *string
			DetectedSourceLanguage *string
		}
	}
}

func (p *Provider) Translate(ctx context.Context, request translation.Request) (translation.Result, error) {
	result := translation.Result{Translations: make([]translation.Text, 0, len(request.Texts))}
	if len(request.Texts) == 0 {
		return result, ctx.Err()
	}
	if strings.TrimSpace(request.TargetLang) == "" {
		return translation.Result{}, errors.New("google translation: target language is required")
	}
	masker, err := translatewire.NewMasker(request, "google")
	if err != nil {
		return translation.Result{}, err
	}
	batches, err := translatewire.Batch(request.Texts, 128, 96<<10, 25_000, masker.Mask)
	if err != nil {
		return translation.Result{}, err
	}
	for _, batch := range batches {
		body := translateRequest{Text: make([]string, len(batch)), Target: request.TargetLang, Source: request.SourceLang, Format: "html"}
		var units int64
		for index, entry := range batch {
			body.Text[index], units = entry.Wire, units+entry.Units
		}
		data, err := call[translationResponse](ctx, p, httpclient.Request{Method: http.MethodPost, URL: "/language/translate/v2", Body: body})
		if err != nil {
			return translation.Result{}, err
		}
		p.sent.Add(units)
		if len(data.Data.Translations) != len(batch) {
			return translation.Result{}, errors.New("google translation: upstream returned an incorrect translation count")
		}
		for index, row := range data.Data.Translations {
			if row.TranslatedText == nil {
				return translation.Result{}, errors.New("google translation: upstream omitted the translated text")
			}
			text, err := masker.Restore(*row.TranslatedText, batch[index])
			if err != nil {
				return translation.Result{}, err
			}
			source := request.SourceLang
			if row.DetectedSourceLanguage != nil {
				source = *row.DetectedSourceLanguage
			}
			result.Translations = append(result.Translations, translation.Text{Text: text, DetectedSourceLang: source})
		}
	}
	return result, nil
}

func (p *Provider) Languages(ctx context.Context, _ translation.LanguageType) ([]translation.Language, error) {
	type response struct {
		Data struct {
			Languages []struct {
				Code string `json:"language"`
				Name *string
			}
		}
	}
	data, err := call[response](ctx, p, httpclient.Request{Method: http.MethodGet, URL: "/language/translate/v2/languages", Query: url.Values{"target": {"en"}}})
	if err != nil {
		return nil, err
	}
	if data.Data.Languages == nil {
		return nil, errors.New("google translation: upstream omitted the language list")
	}
	results := make([]translation.Language, 0, len(data.Data.Languages))
	for _, row := range data.Data.Languages {
		if row.Code == "" {
			return nil, errors.New("google translation: upstream omitted a language code")
		}
		name := row.Code
		if row.Name != nil {
			name = *row.Name
		}
		results = append(results, translation.Language{Code: row.Code, Name: name})
	}
	return results, nil
}

func (p *Provider) Usage(ctx context.Context) (translation.Usage, error) {
	return translation.Usage{Count: p.sent.Load()}, ctx.Err()
}
