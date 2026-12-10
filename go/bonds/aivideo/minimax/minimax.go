// Package minimax submits and polls asynchronous MiniMax H3 video jobs.
package minimax

import (
	"context"
	"encoding/json"
	"fmt"
	"math"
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
	"github.com/molecule-dev/molecule/go/internal/minimaxwire"
	"github.com/molecule-dev/molecule/go/internal/vendorwire"
)

const (
	DefaultBaseURL         = minimaxwire.BaseURL
	DefaultModel           = "MiniMax-H3"
	HighspeedModel         = "MiniMax-H3-Highspeed"
	LiteModel              = "MiniMax-H3-Lite"
	MaxModel               = "MiniMax-H3-Max"
	DefaultDurationSeconds = 5
	DefaultResolution      = "768P"
	DefaultRatio           = "16:9"
	DefaultTimeout         = 120 * time.Second
	submitPath             = "/v2/video_generation"
	statusPath             = "/v2/query/video_generation/"
	maxRequestBytes        = 64 << 20
)

var (
	dotSegment       = regexp.MustCompile(`(?i)^(?:\.|%2e){1,2}$`)
	failureCode      = regexp.MustCompile(`^[A-Za-z0-9_-]{1,48}$`)
	componentEscapes = strings.NewReplacer("+", "%20", "%21", "!", "%27", "'", "%28", "(", "%29", ")", "%2A", "*")
)

type PromptExpansionMode string

const (
	Disabled PromptExpansionMode = "disabled"
	Balanced PromptExpansionMode = "balanced"
	Quality  PromptExpansionMode = "quality"
)

type Config struct {
	APIKey              string `json:"-"`
	BaseURL             string `json:"-"`
	DefaultModel        string
	PromptExpansionMode PromptExpansionMode
	Timeout             time.Duration
	Client              httpclient.Client `json:"-"`
}

func (Config) String() string     { return "MiniMax video generation configuration" }
func (c Config) GoString() string { return c.String() }

// SecretDefinitions describes the MiniMax API credential and optional deployment settings.
func SecretDefinitions() []secrets.Definition {
	optional := false
	return []secrets.Definition{
		minimaxwire.KeyDefinition(),
		minimaxwire.BaseURLDefinition(),
		{
			Key:         "MINIMAX_VIDEO_MODEL",
			Description: "MiniMax video model id — One of MiniMax-H3, MiniMax-H3-Highspeed, MiniMax-H3-Lite, MiniMax-H3-Max. Defaults to MiniMax-H3.",
			HelpURL:     "https://platform.minimax.io/docs/guides/video-generation",
			Required:    &optional,
			Example:     DefaultModel,
		},
	}
}

type Provider struct{ config Config }

var _ aivideo.Provider = (*Provider)(nil)

// New defers environment reads until each call so late secret loading works.
func New(config Config) *Provider { return &Provider{config: config} }

func (*Provider) Name() string       { return "minimax" }
func (*Provider) String() string     { return "MiniMax video generation provider" }
func (p *Provider) GoString() string { return p.String() }

type Failure struct {
	Status int
	Code   string
	Cause  error
}

func (e *Failure) Error() string { return fmt.Sprintf("MiniMax video: %s (%d)", e.Cause, e.Status) }
func (e *Failure) Unwrap() error { return e.Cause }

func choose(value, key, fallback string) string {
	if value == "" {
		value = os.Getenv(key)
	}
	if value == "" {
		return fallback
	}
	return value
}

func (p *Provider) resolve() (Config, vendorwire.Transport, error) {
	config := p.config
	deployment := strings.TrimSpace(choose("", minimaxwire.BaseURLEnv, DefaultBaseURL))
	config.BaseURL, config.APIKey = vendorwire.ScopedAPIKey(strings.TrimSpace(config.BaseURL), deployment, config.APIKey, minimaxwire.APIKeyEnv, config.Client != nil)
	config.APIKey = strings.TrimSpace(config.APIKey)
	if config.APIKey == "" {
		return Config{}, vendorwire.Transport{}, minimaxwire.MissingKey("MiniMax video generation")
	}
	if strings.ContainsAny(config.APIKey, "\r\n\x00") {
		return Config{}, vendorwire.Transport{}, &Failure{Status: 400, Cause: aivideo.ErrInput}
	}
	config.DefaultModel = choose(config.DefaultModel, "MINIMAX_VIDEO_MODEL", DefaultModel)
	if config.Timeout == 0 {
		config.Timeout = DefaultTimeout
	}
	if config.Client == nil {
		var err error
		config.Client, err = nethttp.New(nethttp.Config{BaseURL: config.BaseURL, Timeout: config.Timeout, MaxResponseBytes: 1 << 20, RejectRedirects: true})
		if err != nil {
			return Config{}, vendorwire.Transport{}, &Failure{Status: 400, Cause: aivideo.ErrInput}
		}
	}
	transport, err := vendorwire.New(config.BaseURL, config.Timeout, config.Client)
	if err != nil {
		return Config{}, vendorwire.Transport{}, &Failure{Status: 400, Cause: aivideo.ErrInput}
	}
	return config, transport, nil
}

type errorBody struct {
	Code    json.RawMessage `json:"code"`
	Type    string          `json:"type"`
	Message string          `json:"message"`
}

func safeCode(raw json.RawMessage, fallback, credential string) string {
	var value string
	if len(raw) != 0 && string(raw) != "null" && json.Unmarshal(raw, &value) != nil {
		value = string(raw)
	}
	if value == "" {
		value = fallback
	}
	if !failureCode.MatchString(value) || credential != "" && strings.Contains(value, credential) {
		return ""
	}
	return value
}

func call[T any](ctx context.Context, transport vendorwire.Transport, key, path string, body []byte) (T, error) {
	var value T
	request := httpclient.Request{Method: http.MethodGet, URL: path, Header: http.Header{"Authorization": {"Bearer " + key}}}
	if body != nil {
		request.Method, request.Body = http.MethodPost, body
		request.Header.Set("Content-Type", "application/json")
	}
	response, err := transport.Do(ctx, request)
	if err != nil {
		if ctx.Err() != nil {
			return value, ctx.Err()
		}
		var upstream struct{ Error errorBody }
		_ = json.Unmarshal(response.Body, &upstream)
		return value, &Failure{Status: response.Status, Code: safeCode(upstream.Error.Code, upstream.Error.Type, key), Cause: aivideo.ErrUpstream}
	}
	if json.Unmarshal(response.Body, &value) != nil {
		return value, &Failure{Status: http.StatusBadGateway, Cause: aivideo.ErrResponse}
	}
	return value, nil
}

func (p *Provider) Generate(ctx context.Context, parameters aivideo.GenerateParams) (aivideo.Job, error) {
	config, wire, err := p.resolve()
	if err != nil {
		return aivideo.Job{}, err
	}
	body, err := generationRequest(parameters, config)
	if err != nil {
		return aivideo.Job{}, &Failure{Status: http.StatusBadRequest, Cause: err}
	}
	encoded, err := json.Marshal(body)
	if err != nil || len(encoded) > maxRequestBytes {
		return aivideo.Job{}, &Failure{Status: http.StatusBadRequest, Cause: aivideo.ErrInput}
	}
	response, err := call[struct {
		TaskID   string `json:"task_id"`
		BaseResp struct {
			StatusCode json.RawMessage `json:"status_code"`
		} `json:"base_resp"`
	}](ctx, wire, config.APIKey, submitPath, encoded)
	if err != nil {
		return aivideo.Job{}, err
	}
	if _, ok := taskPath(response.TaskID); !ok || strings.Contains(response.TaskID, config.APIKey) {
		return aivideo.Job{}, &Failure{Status: http.StatusBadGateway, Code: safeCode(response.BaseResp.StatusCode, "", config.APIKey), Cause: aivideo.ErrResponse}
	}
	return aivideo.Job{ID: response.TaskID, Model: body.Model}, nil
}

func taskPath(id string) (string, bool) {
	if id == "" || len(id) > 2048 || strings.ContainsAny(id, "?#\\\x00\r\n\t") {
		return "", false
	}
	segments := strings.Split(id, "/")
	for i, segment := range segments {
		if segment == "" || dotSegment.MatchString(segment) {
			return "", false
		}
		segments[i] = componentEscapes.Replace(url.QueryEscape(segment))
	}
	return statusPath + strings.Join(segments, "/"), true
}

type task struct {
	ID, Model, Status string
	Error             errorBody
	CreatedAt         *float64 `json:"created_at"`
	UpdatedAt         *float64 `json:"updated_at"`
	Duration          *float64
	Content           struct{ URL string }
}

func (p *Provider) GetStatus(ctx context.Context, id string) (aivideo.JobStatus, error) {
	config, wire, err := p.resolve()
	if err != nil {
		return aivideo.JobStatus{}, err
	}
	path, ok := taskPath(id)
	if !ok {
		return aivideo.JobStatus{}, &Failure{Status: http.StatusBadRequest, Cause: aivideo.ErrInput}
	}
	response, err := call[struct{ Task *task }](ctx, wire, config.APIKey, path, nil)
	if err != nil {
		return aivideo.JobStatus{}, err
	}
	if response.Task == nil || response.Task.ID == "" {
		return aivideo.JobStatus{}, &Failure{Status: http.StatusBadGateway, Cause: aivideo.ErrResponse}
	}
	task := response.Task
	model := task.Model
	if strings.Contains(model, config.APIKey) {
		model = ""
	}
	result := aivideo.JobStatus{ID: id, Model: model, CreatedAt: isoTime(task.CreatedAt)}
	switch task.Status {
	case "queued":
		result.Status = aivideo.Pending
	case "running":
		result.Status = aivideo.Processing
	case "succeeded":
		if !mediaURL(task.Content.URL) || strings.Contains(task.Content.URL, config.APIKey) {
			return aivideo.JobStatus{}, &Failure{Status: http.StatusBadGateway, Cause: aivideo.ErrResponse}
		}
		result.Status, result.CompletedAt = aivideo.Completed, isoTime(task.UpdatedAt)
		result.Result = &aivideo.Result{URL: task.Content.URL, MIMEType: "video/mp4", DurationSeconds: task.Duration}
	case "failed", "cancelled":
		result.Status, result.CompletedAt = aivideo.Failed, isoTime(task.UpdatedAt)
		code, message := "", "MiniMax video generation failed."
		if task.Status == "cancelled" {
			code, message = "cancelled", "The MiniMax video task was cancelled."
		}
		result.Error = &aivideo.JobError{Type: safeCode(task.Error.Code, code, config.APIKey), Message: message}
	default:
		return aivideo.JobStatus{}, &Failure{Status: http.StatusBadGateway, Cause: aivideo.ErrResponse}
	}
	return result, nil
}

func isoTime(seconds *float64) string {
	if seconds == nil || math.IsNaN(*seconds) || *seconds < 0 || *seconds >= 253402300800 {
		return ""
	}
	return time.UnixMilli(int64(*seconds * 1000)).UTC().Format("2006-01-02T15:04:05.000Z")
}
