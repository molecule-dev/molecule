// Package kandinsky connects to the vLLM-Omni Kandinsky Videos API.
package kandinsky

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/url"
	"os"
	"regexp"
	"strings"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/http/nethttp"
	"github.com/molecule-dev/molecule/go/core/aivideo"
	"github.com/molecule-dev/molecule/go/core/httpclient"
	"github.com/molecule-dev/molecule/go/core/secrets"
	"github.com/molecule-dev/molecule/go/internal/vendorwire"
)

const (
	DefaultModel      = "kandinskylab/Kandinsky-6.0-Lite-distill-5s-Diffusers"
	DefaultSize       = "864x480"
	DefaultFPS        = 24
	DistilledSteps    = 10
	DistilledGuidance = 1
	DimensionMultiple = 16
	DefaultTimeout    = 300 * time.Second
	endpoint          = "/v1/videos"
	baseEnv           = "KANDINSKY_BASE_URL"
	keyEnv            = "KANDINSKY_API_KEY"
	maxMetadataBytes  = 1 << 20
	maxVideoBytes     = 64 << 20
)

type Config struct {
	BaseURL, APIKey, DefaultModel string
	Timeout                       time.Duration
	Client                        httpclient.Client
}

func (Config) String() string     { return "Kandinsky video generation configuration" }
func (c Config) GoString() string { return c.String() }

func RegisterSecrets(service *secrets.Service) error {
	optional := false
	return service.Register(
		secrets.Definition{Key: baseEnv, Description: "Kandinsky vLLM-Omni base URL"},
		secrets.Definition{Key: keyEnv, Description: "Kandinsky Videos API bearer key", Required: &optional},
		secrets.Definition{Key: "KANDINSKY_MODEL", Description: "Kandinsky registered model ID", Required: &optional},
	)
}

type Provider struct {
	config Config
	cache  contentCache
}

var _ aivideo.Provider = (*Provider)(nil)

func New(config Config) *Provider    { return &Provider{config: config} }
func (*Provider) Name() string       { return "kandinsky" }
func (*Provider) String() string     { return "Kandinsky video generation provider" }
func (p *Provider) GoString() string { return p.String() }

type Failure struct {
	Status int
	Code   string
	Cause  error
}

func (e *Failure) Error() string { return fmt.Sprintf("Kandinsky video: %s (%d)", e.Cause, e.Status) }
func (e *Failure) Unwrap() error { return e.Cause }
func badInput() error            { return &Failure{Status: http.StatusBadRequest, Cause: aivideo.ErrInput} }
func badResponse() error         { return &Failure{Status: http.StatusBadGateway, Cause: aivideo.ErrResponse} }

type connection struct {
	Config
	metadata vendorwire.Transport
	video    vendorwire.Transport
}

func (p *Provider) connect() (connection, error) {
	cfg := p.config
	if cfg.BaseURL == "" {
		cfg.BaseURL = os.Getenv(baseEnv)
	}
	cfg.BaseURL = strings.TrimSuffix(strings.TrimRight(strings.TrimSpace(cfg.BaseURL), "/"), "/v1")
	if cfg.BaseURL == "" {
		return connection{}, secrets.New(nil).NotConfigured(baseEnv, "Kandinsky video generation")
	}
	if cfg.APIKey == "" {
		cfg.APIKey = os.Getenv(keyEnv)
	}
	cfg.APIKey = strings.TrimSpace(cfg.APIKey)
	if strings.ContainsAny(cfg.APIKey, "\r\n\x00") {
		return connection{}, badInput()
	}
	if cfg.DefaultModel == "" {
		cfg.DefaultModel = os.Getenv("KANDINSKY_MODEL")
		if cfg.DefaultModel == "" {
			cfg.DefaultModel = DefaultModel
		}
	}
	if cfg.Timeout == 0 {
		cfg.Timeout = DefaultTimeout
	}
	metadata, err := videoTransport(cfg, maxMetadataBytes)
	if err != nil {
		return connection{}, err
	}
	video, err := videoTransport(cfg, maxVideoBytes)
	if err != nil {
		return connection{}, err
	}
	return connection{Config: cfg, metadata: metadata, video: video}, nil
}

func videoTransport(cfg Config, maxBytes int64) (vendorwire.Transport, error) {
	client := cfg.Client
	if client == nil {
		var err error
		client, err = nethttp.New(nethttp.Config{
			BaseURL: cfg.BaseURL, Timeout: cfg.Timeout, MaxResponseBytes: maxBytes, RejectRedirects: true,
		})
		if err != nil {
			return vendorwire.Transport{}, badInput()
		}
	}
	wire, err := vendorwire.New(cfg.BaseURL, cfg.Timeout, client)
	if err != nil {
		return vendorwire.Transport{}, badInput()
	}
	return wire, nil
}

var dotSegment = regexp.MustCompile(`(?i)^(?:\.|%2e){1,2}$`)
var errorCode = regexp.MustCompile(`^[A-Za-z0-9_-]{1,64}$`)

func jobPath(id string) (string, bool) {
	if id == "" || len(id) > 2048 || strings.ContainsAny(id, "?#\\\x00\r\n\t") {
		return "", false
	}
	for _, segment := range strings.Split(id, "/") {
		if segment == "" || dotSegment.MatchString(segment) {
			return "", false
		}
	}
	return endpoint + "/" + url.PathEscape(id), true
}

type upstreamError struct {
	Code    json.RawMessage `json:"code"`
	Type    string          `json:"type"`
	Message string          `json:"message"`
}

func (e upstreamError) safeCode(key string) string {
	code := e.Type
	if len(e.Code) > 0 && string(e.Code) != "null" {
		if err := json.Unmarshal(e.Code, &code); err != nil {
			code = string(e.Code)
		}
	}
	if !errorCode.MatchString(code) || key != "" && strings.Contains(code, key) {
		return ""
	}
	return code
}

func remote(ctx context.Context, cfg connection, path, method string, content []byte, mediaType string, video bool) ([]byte, error) {
	wire := cfg.metadata
	headers := make(http.Header)
	headers.Set("Accept", "application/json")
	if video {
		wire = cfg.video
		headers.Set("Accept", "video/mp4")
	}
	if cfg.APIKey != "" {
		headers.Set("Authorization", "Bearer "+cfg.APIKey)
	}
	if mediaType != "" {
		headers.Set("Content-Type", mediaType)
	}
	request := httpclient.Request{Method: method, URL: path, Header: headers}
	if content != nil {
		request.Body = content
	}
	data, err := wire.Do(ctx, request)
	if err != nil {
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		if data.Status >= 200 && data.Status < 300 {
			if video {
				return nil, &Failure{Cause: aivideo.ErrUpstream}
			}
			return nil, badResponse()
		}
		var envelope struct{ Error upstreamError }
		_ = json.Unmarshal(data.Body, &envelope)
		return nil, &Failure{Status: data.Status, Code: envelope.Error.safeCode(cfg.APIKey), Cause: aivideo.ErrUpstream}
	}
	cap := maxMetadataBytes
	if video {
		cap = maxVideoBytes
	}
	if len(data.Body) == 0 || len(data.Body) > cap {
		return nil, badResponse()
	}
	return data.Body, nil
}

type metadata struct {
	ID          string          `json:"id"`
	Status      string          `json:"status"`
	Model       string          `json:"model"`
	CreatedAt   json.RawMessage `json:"created_at"`
	CompletedAt json.RawMessage `json:"completed_at"`
	ExpiresAt   json.RawMessage `json:"expires_at"`
	MediaType   string          `json:"media_type"`
	Duration    *float64        `json:"duration_s"`
	Error       upstreamError   `json:"error"`
}

func (p *Provider) Generate(ctx context.Context, params aivideo.GenerateParams) (aivideo.Job, error) {
	cfg, err := p.connect()
	if err != nil {
		return aivideo.Job{}, err
	}
	model := params.Model
	if model == "" {
		model = cfg.DefaultModel
	}
	content, mimeType, err := form(params, model)
	if err != nil {
		return aivideo.Job{}, err
	}
	response, err := remote(ctx, cfg, endpoint, http.MethodPost, content, mimeType, false)
	if err != nil {
		return aivideo.Job{}, err
	}
	var record metadata
	if json.Unmarshal(response, &record) != nil {
		return aivideo.Job{}, badResponse()
	}
	if _, valid := jobPath(record.ID); !valid {
		return aivideo.Job{}, badResponse()
	}
	return aivideo.Job{ID: record.ID, Model: model, CreatedAt: iso(record.CreatedAt)}, nil
}

func (p *Provider) GetStatus(ctx context.Context, id string) (aivideo.JobStatus, error) {
	path, valid := jobPath(id)
	if !valid {
		return aivideo.JobStatus{}, badInput()
	}
	cfg, err := p.connect()
	if err != nil {
		return aivideo.JobStatus{}, err
	}
	response, err := remote(ctx, cfg, path, http.MethodGet, nil, "", false)
	if err != nil {
		return aivideo.JobStatus{}, err
	}
	var meta metadata
	if json.Unmarshal(response, &meta) != nil {
		return aivideo.JobStatus{}, badResponse()
	}
	if meta.ID == "" {
		meta.ID = id
	}
	result := aivideo.JobStatus{ID: meta.ID, Model: meta.Model, CreatedAt: iso(meta.CreatedAt), CompletedAt: iso(meta.CompletedAt)}
	switch meta.Status {
	case "queued", "pending":
		result.Status = aivideo.Pending
	case "in_progress", "processing":
		result.Status = aivideo.Processing
	case "failed":
		result.Status = aivideo.Failed
		message := strings.TrimSpace(meta.Error.Message)
		if message == "" || len(message) > 500 || strings.ContainsAny(message, "\r\n\x00") || cfg.APIKey != "" && strings.Contains(message, cfg.APIKey) {
			message = "Kandinsky video generation failed."
		}
		result.Error = &aivideo.JobError{Type: meta.Error.safeCode(cfg.APIKey), Message: message}
	case "completed":
		result.Status = aivideo.Completed
		mimeType := meta.MediaType
		if mimeType == "" {
			mimeType = "video/mp4"
		}
		result.Result = &aivideo.Result{MIMEType: mimeType, ExpiresAt: iso(meta.ExpiresAt), DurationSeconds: meta.Duration}
		if cfg.APIKey == "" {
			result.Result.URL = cfg.BaseURL + path + "/content"
		} else {
			result.Result.Data, err = p.cache.download(ctx, cfg, path+"/content")
			if err != nil {
				return aivideo.JobStatus{}, err
			}
		}
	default:
		return aivideo.JobStatus{}, badResponse()
	}
	return result, nil
}
