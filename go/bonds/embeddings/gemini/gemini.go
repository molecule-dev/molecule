// Package gemini implements Google's text and multimodal embeddings API.
package gemini

import (
	"context"
	"encoding/json"
	"errors"
	"mime"
	"net/http"
	"net/url"
	"os"
	"regexp"
	"strings"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/http/nethttp"
	"github.com/molecule-dev/molecule/go/core/embeddings"
	"github.com/molecule-dev/molecule/go/core/httpclient"
	"github.com/molecule-dev/molecule/go/internal/embeddingwire"
)

// Config sets authentication, model, input defaults, and outbound transport.
type Config struct {
	APIKey, BaseURL, DefaultModel string
	Dimensions, BatchSize         int
	DefaultTask                   embeddings.Task
	DisablePrefixes               bool
	Client                        httpclient.Client
}

type Provider struct {
	config Config
	custom bool
}

var _ embeddings.MultimodalProvider = (*Provider)(nil)

// New validates Gemini configuration. A custom gateway may operate without a key.
func New(config Config) (*Provider, error) {
	if config.BaseURL == "" {
		config.BaseURL = os.Getenv("GOOGLE_AI_BASE_URL")
	}
	custom := config.BaseURL != ""
	if !custom {
		config.BaseURL = "https://generativelanguage.googleapis.com/v1beta"
	}
	if config.DefaultModel == "" {
		config.DefaultModel = "gemini-embedding-2"
	}
	if config.BatchSize == 0 {
		config.BatchSize = 100
	}
	if config.DefaultTask == "" {
		config.DefaultTask = embeddings.Search
	}
	if config.BatchSize < 1 || config.BatchSize > 100 || !validDimensions(config.Dimensions) || taskNames[config.DefaultTask] == "" {
		return nil, errors.New("gemini embeddings: invalid dimensions, batch size, or task")
	}
	base, err := embeddingwire.BaseURL(config.BaseURL)
	if err != nil {
		return nil, err
	}
	config.BaseURL = base
	if config.Client == nil {
		config.Client, err = nethttp.New(nethttp.Config{BaseURL: base, Timeout: 45 * time.Second, MaxResponseBytes: 16 << 20})
		if err != nil {
			return nil, err
		}
	}
	return &Provider{config: config, custom: custom}, nil
}

func (*Provider) Name() string { return "gemini" }

func (*Provider) Modalities() []embeddings.Modality {
	return []embeddings.Modality{embeddings.Text, embeddings.Image, embeddings.Audio, embeddings.Video}
}

var taskNames = map[embeddings.Task]string{
	embeddings.Search: "search result", embeddings.QuestionAnswering: "question answering", embeddings.FactChecking: "fact checking",
	embeddings.CodeRetrieval: "code retrieval", embeddings.Classification: "classification", embeddings.Clustering: "clustering", embeddings.Similarity: "sentence similarity",
}

var modelName = regexp.MustCompile(`^[a-zA-Z0-9][a-zA-Z0-9_.-]*$`)
var mediaPlaceholders = regexp.MustCompile(`\s*<\|(image|audio|video)\|>`)

func validDimensions(dimensions int) bool {
	return dimensions == 0 || dimensions >= 128 && dimensions <= 3072
}

func (p *Provider) prefix(text string, options embeddings.Options) string {
	if p.config.DisablePrefixes || strings.HasPrefix(text, "task: ") || strings.HasPrefix(text, "title: ") {
		return text
	}
	if options.InputType == embeddings.QueryInput || options.Task == embeddings.Classification || options.Task == embeddings.Clustering || options.Task == embeddings.Similarity {
		return "task: " + taskNames[options.Task] + " | query: " + text
	}
	return "title: none | text: " + text
}

type mediaData struct {
	MIMEType string `json:"mime_type"`
	FileURI  string `json:"file_uri,omitempty"`
	Data     []byte `json:"data,omitempty"`
}

type part struct {
	Text *string    `json:"text,omitempty"`
	File *mediaData `json:"file_data,omitempty"`
	Data *mediaData `json:"inline_data,omitempty"`
}

type content struct {
	Parts []part `json:"parts"`
}

type request struct {
	Model      string  `json:"model"`
	Content    content `json:"content"`
	Dimensions int     `json:"output_dimensionality,omitempty"`
}

type response struct {
	Embeddings []struct {
		Values []float64 `json:"values"`
	} `json:"embeddings"`
	Usage struct {
		PromptTokens int `json:"promptTokenCount"`
	} `json:"usageMetadata"`
}

func (p *Provider) options(options embeddings.Options) (embeddings.Options, error) {
	if p.config.Client == nil {
		return options, errors.New("gemini embeddings: configure a provider first")
	}
	if options.Model == "" {
		options.Model = p.config.DefaultModel
	}
	if options.Dimensions == 0 {
		options.Dimensions = p.config.Dimensions
	}
	if options.Task == "" {
		options.Task = p.config.DefaultTask
	}
	if options.InputType == "" {
		options.InputType = embeddings.DocumentInput
	}
	if !modelName.MatchString(options.Model) || !validDimensions(options.Dimensions) || taskNames[options.Task] == "" ||
		(options.InputType != embeddings.QueryInput && options.InputType != embeddings.DocumentInput) {
		return options, errors.New("gemini embeddings: invalid model, dimensions, task, or input type")
	}
	return options, nil
}

func (p *Provider) Embed(ctx context.Context, inputs []string, options embeddings.Options) (embeddings.Result, error) {
	options, err := p.options(options)
	if err != nil {
		return embeddings.Result{}, err
	}
	parts := make([]content, 0, len(inputs))
	for _, input := range inputs {
		text := p.prefix(input, options)
		parts = append(parts, content{Parts: []part{{Text: &text}}})
	}
	return p.embed(ctx, parts, options)
}

func (p *Provider) EmbedContent(ctx context.Context, inputs []embeddings.Content, options embeddings.Options) (embeddings.Result, error) {
	options, err := p.options(options)
	if err != nil {
		return embeddings.Result{}, err
	}
	contents := make([]content, 0, len(inputs))
	for _, input := range inputs {
		parts := make([]part, 0, 4)
		if text := strings.TrimSpace(mediaPlaceholders.ReplaceAllString(input.Text, "")); text != "" {
			text = p.prefix(text, options)
			parts = append(parts, part{Text: &text})
		}
		for _, item := range []struct {
			media *embeddings.Media
			kind  string
		}{{input.Image, "image"}, {input.Audio, "audio"}, {input.Video, "video"}} {
			if item.media != nil {
				media, err := buildMedia(*item.media, item.kind)
				if err != nil {
					return embeddings.Result{}, err
				}
				parts = append(parts, media)
			}
		}
		if len(parts) == 0 {
			return embeddings.Result{}, errors.New("gemini embeddings: a content input needs text or media")
		}
		contents = append(contents, content{Parts: parts})
	}
	return p.embed(ctx, contents, options)
}

func buildMedia(media embeddings.Media, kind string) (part, error) {
	mediaType, _, err := mime.ParseMediaType(media.MIMEType)
	if err != nil || !strings.HasPrefix(mediaType, kind+"/") {
		return part{}, errors.New("gemini embeddings: provide a MIME type matching the media kind")
	}
	if media.URI != "" {
		uri, err := url.Parse(media.URI)
		if err != nil || len(media.Bytes) != 0 || uri.Host == "" || uri.User != nil || (uri.Scheme != "https" && uri.Scheme != "gs") {
			return part{}, errors.New("gemini embeddings: provide an HTTPS or Cloud Storage file URI")
		}
		return part{File: &mediaData{MIMEType: mediaType, FileURI: media.URI}}, nil
	}
	if len(media.Bytes) == 0 || len(media.Bytes) > 14<<20 {
		return part{}, errors.New("gemini embeddings: inline media must be between 1 byte and 14 MiB")
	}
	return part{Data: &mediaData{MIMEType: mediaType, Data: media.Bytes}}, nil
}

func (p *Provider) embed(ctx context.Context, inputs []content, options embeddings.Options) (embeddings.Result, error) {
	result := embeddings.Result{Model: options.Model, Vectors: make([][]float64, 0, len(inputs))}
	if len(inputs) == 0 {
		return result, ctx.Err()
	}
	key := p.config.APIKey
	if key == "" && !p.custom {
		key = os.Getenv("GOOGLE_AI_API_KEY")
		if key == "" {
			key = os.Getenv("GEMINI_API_KEY")
		}
		if key == "" {
			return embeddings.Result{}, errors.New("gemini embeddings: GOOGLE_AI_API_KEY is required")
		}
	}
	header := make(http.Header)
	if key != "" {
		header.Set("X-Goog-Api-Key", key)
	}
	modelPath := "models/" + options.Model
	dimensions := options.Dimensions
	const maxBatchBytes = 19 << 20
	requests := make([]json.RawMessage, 0, p.config.BatchSize)
	batchBytes := 0
	flush := func() error {
		data, err := embeddingwire.Post[response](ctx, p.config.Client, httpclient.Request{
			Method: http.MethodPost, URL: p.config.BaseURL + "/" + modelPath + ":batchEmbedContents", Header: header,
			Body: struct {
				Requests []json.RawMessage `json:"requests"`
			}{requests},
		}, 429, 500, 503)
		if err != nil {
			return err
		}
		vectors := make([][]float64, 0, len(data.Embeddings))
		for _, embedding := range data.Embeddings {
			vectors = append(vectors, embedding.Values)
		}
		if err := embeddingwire.Vectors(vectors, len(requests), dimensions); err != nil {
			return err
		}
		dimensions = len(vectors[0])
		result.Vectors = append(result.Vectors, vectors...)
		result.Usage.PromptTokens += data.Usage.PromptTokens
		result.Usage.TotalTokens += data.Usage.PromptTokens
		clear(requests)
		requests = requests[:0]
		batchBytes = 0
		return nil
	}
	for _, input := range inputs {
		if err := ctx.Err(); err != nil {
			return embeddings.Result{}, err
		}
		data, err := json.Marshal(request{Model: modelPath, Content: input, Dimensions: options.Dimensions})
		if err != nil {
			return embeddings.Result{}, err
		}
		if len(data)+1 > maxBatchBytes {
			return embeddings.Result{}, errors.New("gemini embeddings: content exceeds the request size limit")
		}
		if len(requests) == p.config.BatchSize || batchBytes+len(data)+1 > maxBatchBytes {
			if err := flush(); err != nil {
				return embeddings.Result{}, err
			}
		}
		requests = append(requests, data)
		batchBytes += len(data) + 1
	}
	if len(requests) != 0 {
		if err := flush(); err != nil {
			return embeddings.Result{}, err
		}
	}
	return result, nil
}
