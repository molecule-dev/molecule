// Package madlad implements the MADLAD-400 sidecar translation protocol.
package madlad

import (
	"context"
	"errors"
	"net/http"
	"os"
	"regexp"
	"slices"
	"strings"
	"sync/atomic"
	"time"
	"unicode/utf8"

	"github.com/molecule-dev/molecule/go/bonds/http/nethttp"
	"github.com/molecule-dev/molecule/go/core/httpclient"
	"github.com/molecule-dev/molecule/go/core/translation"
	"github.com/molecule-dev/molecule/go/internal/hostedwire"
	"github.com/molecule-dev/molecule/go/internal/translatewire"
	"github.com/molecule-dev/molecule/go/internal/vendorwire"
	"golang.org/x/sync/singleflight"
)

const DefaultBaseURL = "http://127.0.0.1:8765"

var (
	ErrResponse = errors.New("madlad: invalid sidecar response")
	errSidecar  = errors.New("madlad: sidecar refused the request")
)

type UnsupportedLanguageError struct{ TargetLang string }

func (*UnsupportedLanguageError) Error() string { return "madlad: unsupported target language" }
func (*UnsupportedLanguageError) Code() string  { return "UNSUPPORTED_LANGUAGE" }

type Config struct {
	BaseURL   string
	APIKey    string `json:"-"`
	BatchSize int
	BeamSize  int
	MaxLength int
	Timeout   time.Duration
	Client    httpclient.Client `json:"-"`
}

type Provider struct {
	config Config
	known  atomic.Pointer[[]string]
	lookup singleflight.Group
	usage  atomic.Int64
}

var _ translation.Provider = (*Provider)(nil)

func (Config) String() string        { return "MADLAD sidecar configuration" }
func (c Config) GoString() string    { return c.String() }
func (*Provider) String() string     { return "MADLAD translation provider" }
func (p *Provider) GoString() string { return p.String() }

func New(config Config) (*Provider, error) {
	deployment := os.Getenv("MADLAD_BASE_URL")
	if deployment == "" {
		deployment = DefaultBaseURL
	}
	if config.BaseURL == "" {
		config.BaseURL = deployment
	}
	var err error
	config.BaseURL, err = hostedwire.BaseURL(config.BaseURL)
	if err != nil {
		return nil, err
	}
	if endpoint, err := hostedwire.BaseURL(deployment); err == nil && config.BaseURL == endpoint && config.APIKey == "" {
		config.APIKey = os.Getenv("MADLAD_API_KEY")
	}
	if config.BatchSize == 0 {
		config.BatchSize = 32
	}
	if config.BeamSize == 0 {
		config.BeamSize = 1
	}
	if config.MaxLength == 0 {
		config.MaxLength = 256
	}
	if config.Timeout == 0 {
		config.Timeout = 10 * time.Minute
	}
	if config.BatchSize < 1 || config.BatchSize > 128 || config.BeamSize < 1 || config.BeamSize > 16 ||
		config.MaxLength < 1 || config.MaxLength > 4096 || config.Timeout < 0 || strings.ContainsAny(config.APIKey, "\r\n") {
		return nil, errors.New("madlad: invalid sidecar configuration")
	}
	if config.Client == nil {
		config.Client, err = nethttp.New(nethttp.Config{BaseURL: config.BaseURL, Timeout: config.Timeout, MaxResponseBytes: 4 << 20, RejectRedirects: true})
		if err != nil {
			return nil, err
		}
	}
	return &Provider{config: config}, nil
}

func (*Provider) Name() string { return "madlad" }

func (p *Provider) Translate(ctx context.Context, input translation.Request) (translation.Result, error) {
	if err := ctx.Err(); err != nil {
		return translation.Result{}, err
	}
	if len(input.Texts) == 0 {
		return translation.Result{Translations: []translation.Text{}}, nil
	}
	if len(input.Texts) > 512 || len(input.TargetLang) > 128 {
		return translation.Result{}, errors.New("madlad: too many texts or invalid target language")
	}
	splitter, err := translatewire.NewSplitter(input.Protect, markerPatterns())
	if err != nil {
		return translation.Result{}, err
	}
	const byteBudget = 1 << 20
	var size int
	var units int64
	jobs := make([]pieceJob, len(input.Texts))
	for index, text := range input.Texts {
		size += len(text)
		if len(text) > 64<<10 || size > byteBudget || !utf8.ValidString(text) {
			return translation.Result{}, errors.New("madlad: invalid text encoding or byte limit exceeded")
		}
		units += translatewire.UTF16Units(text)
		pieces := splitter.Split(text)
		if len(pieces.Originals) > 4096 {
			return translation.Result{}, errors.New("madlad: too many protected occurrences in one text")
		}
		jobs[index] = pieceJob{index, pieces}
	}
	known, err := p.languages(ctx)
	if err != nil {
		return translation.Result{}, err
	}
	target := LanguageToken(input.TargetLang, known)
	if !slices.Contains(known, target) {
		return translation.Result{}, &UnsupportedLanguageError{TargetLang: input.TargetLang}
	}
	// Usage counts accepted input once, including calls the sidecar refuses.
	p.usage.Add(units)
	output := make([]string, len(jobs))
	for _, marker := range markerForms {
		if len(jobs) == 0 {
			break
		}
		texts := make([]string, len(jobs))
		for index, job := range jobs {
			texts[index] = mask(job.text, marker)
		}
		translated, err := p.send(ctx, texts, target)
		if err != nil {
			return translation.Result{}, err
		}
		pending := jobs[:0]
		for i, job := range jobs {
			text, ok := restore(translated[i], job.text.Originals, marker)
			if ok {
				output[job.index] = text
			} else {
				pending = append(pending, job)
			}
		}
		jobs = pending
	}
	if err := p.translatePieces(ctx, jobs, target, output); err != nil {
		return translation.Result{}, err
	}
	result := translation.Result{Translations: make([]translation.Text, len(output))}
	for i, text := range output {
		result.Translations[i] = translation.Text{Text: text, DetectedSourceLang: input.SourceLang}
	}
	return result, nil
}

var languageToken = regexp.MustCompile(`^[a-z]{2,8}(?:_[A-Za-z0-9]{1,9}){0,3}$`)

type languageResponse struct {
	Languages []string `json:"languages"`
}

func (p *Provider) languages(ctx context.Context) ([]string, error) {
	if known := p.known.Load(); known != nil {
		return *known, nil
	}
	response := p.lookup.DoChan("languages", func() (any, error) {
		if known := p.known.Load(); known != nil {
			return *known, nil
		}
		// The caller waits on its own cancellation above. The shared request has
		// a separate deadline so one disconnect cannot cancel other callers.
		lookupContext, cancel := context.WithTimeout(context.WithoutCancel(ctx), 4*min(p.config.Timeout, 10*time.Minute)+7*time.Second)
		defer cancel()
		body, err := request[languageResponse](lookupContext, p, http.MethodGet, "/languages", nil)
		if err != nil {
			return nil, err
		}
		if len(body.Languages) == 0 || len(body.Languages) > 1024 {
			return nil, ErrResponse
		}
		seen := make(map[string]bool, len(body.Languages))
		for _, token := range body.Languages {
			if seen[token] || !languageToken.MatchString(token) {
				return nil, ErrResponse
			}
			seen[token] = true
		}
		p.known.Store(&body.Languages)
		return body.Languages, nil
	})
	select {
	case <-ctx.Done():
		return nil, ctx.Err()
	case result := <-response:
		if result.Err != nil {
			return nil, result.Err
		}
		return result.Val.([]string), nil
	}
}

func (p *Provider) Languages(ctx context.Context, _ translation.LanguageType) ([]translation.Language, error) {
	known, err := p.languages(ctx)
	if err != nil {
		return nil, err
	}
	result := make([]translation.Language, len(known))
	for i, code := range known {
		result[i] = translation.Language{Code: code, Name: LanguageName(code)}
	}
	return result, nil
}

func (p *Provider) Usage(ctx context.Context) (translation.Usage, error) {
	if err := ctx.Err(); err != nil {
		return translation.Usage{}, err
	}
	return translation.Usage{Count: p.usage.Load()}, nil
}

type sidecarRequest struct {
	Texts     []string `json:"texts"`
	Target    string   `json:"target"`
	BeamSize  int      `json:"beamSize"`
	MaxLength int      `json:"maxLength"`
}

func (p *Provider) send(ctx context.Context, texts []string, target string) ([]string, error) {
	out := make([]string, 0, len(texts))
	for offset := 0; offset < len(texts); {
		end, size := offset, 0
		for end < len(texts) && end-offset < p.config.BatchSize {
			size += len(texts[end])
			if size > 96<<10 {
				break
			}
			end++
		}
		if end == offset {
			return nil, errors.New("madlad: translation piece exceeds the request limit")
		}
		batch := texts[offset:end]
		data, err := request[struct {
			Translations []*string `json:"translations"`
		}](ctx, p, http.MethodPost, "/translate",
			sidecarRequest{batch, target, p.config.BeamSize, p.config.MaxLength})
		if err != nil {
			return nil, err
		}
		if len(data.Translations) != len(batch) {
			return nil, ErrResponse
		}
		for _, value := range data.Translations {
			if value == nil {
				return nil, ErrResponse
			}
			out = append(out, *value)
		}
		offset = end
	}
	return out, nil
}

func request[T any](ctx context.Context, p *Provider, method, path string, body any) (T, error) {
	var zero T
	header := http.Header{"Accept": {"application/json"}}
	if p.config.APIKey != "" {
		header.Set("Authorization", "Bearer "+p.config.APIKey)
	}
	const maxAttempts = 4
	var last error
	for attempt := range maxAttempts {
		if attempt != 0 {
			timer := time.NewTimer(time.Duration(1<<attempt) * 500 * time.Millisecond)
			select {
			case <-ctx.Done():
				timer.Stop()
				return zero, ctx.Err()
			case <-timer.C:
			}
		}
		value, response, err := httpclient.JSON[T](ctx, p.config.Client, httpclient.Request{Method: method,
			URL: p.config.BaseURL + path, Body: body, Header: header, Timeout: p.config.Timeout})
		if ctx.Err() != nil {
			return zero, ctx.Err()
		}
		if response.Status >= 200 && response.Status < 300 {
			if err != nil {
				return zero, ErrResponse
			}
			return value, nil
		}
		if response.Status != 0 {
			last = &vendorwire.Failure{Status: response.Status, Cause: errSidecar}
		}
		if response.Status != 0 && response.Status != 502 && response.Status != 503 && response.Status != 504 {
			return zero, last
		}
	}
	if last != nil {
		return zero, last
	}
	return zero, errors.New("madlad: sidecar did not respond within the retry limit")
}
