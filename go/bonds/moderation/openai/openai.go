// Package openai supplies the native OpenAI text and image classifier.
package openai

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"net/http"
	"os"
	"slices"
	"sort"
	"strings"
	"time"

	"github.com/molecule-dev/molecule/go/core/httpclient"
	"github.com/molecule-dev/molecule/go/core/moderation"
	"github.com/molecule-dev/molecule/go/internal/vendorwire"
)

const (
	maxText  = 400_000
	maxImage = 20 << 20
)

type Config struct {
	APIKey, BaseURL, Model string
	Timeout                time.Duration
	Client                 httpclient.Client
}

type Classifier struct {
	transport  vendorwire.Transport
	key, model string
}

var _ moderation.Classifier = (*Classifier)(nil)

func New(cfg Config) (*Classifier, error) {
	if cfg.APIKey == "" {
		cfg.APIKey = os.Getenv("OPENAI_API_KEY")
	}
	if cfg.BaseURL == "" {
		cfg.BaseURL = os.Getenv("OPENAI_BASE_URL")
	}
	if cfg.BaseURL == "" {
		cfg.BaseURL = "https://api.openai.com"
	}
	if cfg.Model == "" {
		cfg.Model = "omni-moderation-latest"
	}
	if cfg.Timeout == 0 {
		cfg.Timeout = 30 * time.Second
	}
	transport, err := vendorwire.New(strings.TrimSuffix(strings.TrimRight(cfg.BaseURL, "/"), "/v1"), cfg.Timeout, cfg.Client)
	if err != nil {
		return nil, err
	}
	return &Classifier{transport, cfg.APIKey, cfg.Model}, nil
}

func (*Classifier) Name() string { return "openai" }

type input struct {
	Type  string    `json:"type"`
	Text  string    `json:"text,omitempty"`
	Image *imageURL `json:"image_url,omitempty"`
}

type imageURL struct {
	URL string `json:"url"`
}

func (c *Classifier) Check(ctx context.Context, content string, options moderation.Options) (moderation.Result, error) {
	if len(content) == 0 || len(content) > maxText {
		return moderation.Result{}, moderation.ErrInput
	}
	return c.moderate(ctx, input{Type: "text", Text: content}, options)
}

func (c *Classifier) CheckImage(ctx context.Context, image []byte, options moderation.ImageOptions) (moderation.Result, error) {
	mime, err := moderation.ImageMIME(options.MIMEType)
	if err != nil || len(image) == 0 || len(image) > maxImage {
		return moderation.Result{}, moderation.ErrInput
	}
	url := "data:" + mime + ";base64," + base64.StdEncoding.EncodeToString(image)
	return c.moderate(ctx, input{Type: "image_url", Image: &imageURL{URL: url}}, options.Options)
}

type entry struct {
	Categories map[string]bool `json:"categories"`
	Scores     json.RawMessage `json:"category_scores"`
}

func (c *Classifier) moderate(ctx context.Context, item input, options moderation.Options) (moderation.Result, error) {
	if err := options.Validate(); err != nil {
		return moderation.Result{}, err
	}
	if c.key == "" {
		return moderation.Result{}, &vendorwire.Failure{Status: 401, Cause: moderation.ErrMissingKey}
	}
	body, err := json.Marshal(struct {
		Model string  `json:"model"`
		Input []input `json:"input"`
	}{c.model, []input{item}})
	if err != nil {
		return moderation.Result{}, moderation.ErrInput
	}
	response, err := c.transport.Do(ctx, httpclient.Request{Method: http.MethodPost, URL: "/v1/moderations",
		Header: http.Header{"Authorization": {"Bearer " + c.key}, "Content-Type": {"application/json"}, "Accept": {"application/json"}}, Body: body})
	if err != nil {
		if ctx.Err() != nil {
			return moderation.Result{}, ctx.Err()
		}
		return moderation.Result{}, &vendorwire.Failure{Status: response.Status, Cause: moderation.ErrUpstream}
	}
	var wire struct {
		Results []entry `json:"results"`
	}
	if json.Unmarshal(response.Body, &wire) != nil || len(wire.Results) != 1 {
		return moderation.Result{}, &vendorwire.Failure{Status: response.Status, Cause: moderation.ErrUpstream}
	}
	result, err := normalize(wire.Results[0], options)
	if err != nil {
		return moderation.Result{}, &vendorwire.Failure{Status: response.Status, Cause: err}
	}
	return result, nil
}

func normalize(value entry, options moderation.Options) (moderation.Result, error) {
	decoder := json.NewDecoder(bytes.NewReader(value.Scores))
	if start, err := decoder.Token(); err != nil || start != json.Delim('{') {
		return moderation.Result{}, moderation.ErrUpstream
	}
	result := moderation.Result{Categories: []moderation.CategoryResult{}}
	seen := make(map[string]bool)
	for decoder.More() {
		token, err := decoder.Token()
		name, named := token.(string)
		var score *float64
		if err != nil || !named || name == "" || seen[name] || decoder.Decode(&score) != nil || score == nil || !moderation.ValidScore(*score) {
			return moderation.Result{}, moderation.ErrUpstream
		}
		seen[name] = true
		if len(options.Categories) > 0 && !slices.Contains(options.Categories, name) {
			continue
		}
		flagged := value.Categories[name]
		if options.Threshold != nil {
			flagged = *score >= *options.Threshold
		}
		result.Categories = append(result.Categories, moderation.CategoryResult{Category: name, Flagged: flagged, Score: *score})
		result.Flagged = result.Flagged || flagged
	}
	if _, err := decoder.Token(); err != nil || len(seen) == 0 {
		return moderation.Result{}, moderation.ErrUpstream
	}
	sort.SliceStable(result.Categories, func(i, j int) bool { return result.Categories[i].Score > result.Categories[j].Score })
	return result, nil
}
