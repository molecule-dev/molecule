// Package ltx submits and polls jobs on the hosted LTX V2 video API.
package ltx

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/url"
	"os"
	"regexp"
	"slices"
	"strings"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/http/nethttp"
	"github.com/molecule-dev/molecule/go/core/aivideo"
	"github.com/molecule-dev/molecule/go/core/httpclient"
	"github.com/molecule-dev/molecule/go/core/secrets"
	"github.com/molecule-dev/molecule/go/internal/vendorwire"
)

const (
	DefaultBaseURL    = "https://api.ltx.io"
	DefaultModel      = "ltx-2-5-fast"
	DefaultResolution = "1280x720"
	DefaultTimeout    = 120 * time.Second
	apiKeyEnv         = "LTXV_API_KEY"
	textEndpoint      = "text-to-video"
	imageEndpoint     = "image-to-video"
)

var models = []string{"ltx-2-3-fast", "ltx-2-3-pro", "ltx-2-5-fast", "ltx-2-5-pro"}
var motions = []aivideo.CameraMotion{
	aivideo.DollyIn, aivideo.DollyOut, aivideo.DollyLeft, aivideo.DollyRight,
	aivideo.JibUp, aivideo.JibDown, aivideo.Static, aivideo.FocusShift,
}

func Models() []string                      { return slices.Clone(models) }
func CameraMotions() []aivideo.CameraMotion { return slices.Clone(motions) }

func RegisterSecrets(service *secrets.Service) error {
	optional := false
	return service.Register(
		secrets.Definition{Key: apiKeyEnv, Description: "LTX developer console API key", HelpURL: "https://console.ltx.video"},
		secrets.Definition{Key: "LTX_MODEL", Description: "LTX model ID", HelpURL: "https://docs.ltx.io/models", Required: &optional},
		secrets.Definition{Key: "LTX_BASE_URL", Description: "LTX API base URL", HelpURL: "https://docs.ltx.io", Required: &optional},
	)
}

type Config struct {
	APIKey          string
	BaseURL         string
	DefaultModel    string
	Timeout         time.Duration
	Client          httpclient.Client
	UploadTransport http.RoundTripper
}

func (Config) String() string     { return "LTX video generation configuration" }
func (c Config) GoString() string { return c.String() }

type Provider struct{ config Config }

var _ aivideo.Provider = (*Provider)(nil)

// New resolves settings on each operation, including secrets loaded after startup.
func New(config Config) *Provider    { return &Provider{config} }
func (*Provider) Name() string       { return "ltx" }
func (*Provider) String() string     { return "LTX video generation provider" }
func (p *Provider) GoString() string { return p.String() }

type Failure struct {
	Status int
	Code   string
	Cause  error
}

func (e *Failure) Error() string { return fmt.Sprintf("LTX video: %s (%d)", e.Cause, e.Status) }
func (e *Failure) Unwrap() error { return e.Cause }

func badInput() error    { return &Failure{Status: http.StatusBadRequest, Cause: aivideo.ErrInput} }
func badResponse() error { return &Failure{Status: http.StatusBadGateway, Cause: aivideo.ErrResponse} }

func (p *Provider) configuration() (Config, vendorwire.Transport, error) {
	cfg := p.config
	if cfg.APIKey == "" {
		cfg.APIKey = os.Getenv(apiKeyEnv)
	}
	cfg.APIKey = strings.TrimSpace(cfg.APIKey)
	if cfg.APIKey == "" {
		return Config{}, vendorwire.Transport{}, secrets.New(nil).NotConfigured(apiKeyEnv, "LTX video generation")
	}
	if strings.ContainsAny(cfg.APIKey, "\r\n\x00") {
		return Config{}, vendorwire.Transport{}, badInput()
	}
	if cfg.DefaultModel == "" {
		cfg.DefaultModel = os.Getenv("LTX_MODEL")
		if cfg.DefaultModel == "" {
			cfg.DefaultModel = DefaultModel
		}
	}
	if cfg.BaseURL == "" {
		cfg.BaseURL = os.Getenv("LTX_BASE_URL")
		if cfg.BaseURL == "" {
			cfg.BaseURL = DefaultBaseURL
		}
	}
	cfg.BaseURL = strings.TrimRight(strings.TrimSpace(cfg.BaseURL), "/")
	if cfg.Timeout == 0 {
		cfg.Timeout = DefaultTimeout
	}
	if cfg.Client == nil {
		var err error
		cfg.Client, err = nethttp.New(nethttp.Config{BaseURL: cfg.BaseURL, Timeout: cfg.Timeout, MaxResponseBytes: 1 << 20, RejectRedirects: true})
		if err != nil {
			return Config{}, vendorwire.Transport{}, badInput()
		}
	}
	wire, err := vendorwire.New(cfg.BaseURL, cfg.Timeout, cfg.Client)
	if err != nil {
		return Config{}, vendorwire.Transport{}, badInput()
	}
	return cfg, wire, nil
}

type apiError struct {
	Type    string `json:"type"`
	Message string `json:"message"`
}

var errorType = regexp.MustCompile(`^[A-Za-z][A-Za-z0-9_-]{0,63}$`)

func (e apiError) safeType(apiKey string) string {
	if !errorType.MatchString(e.Type) || strings.Contains(e.Type, apiKey) {
		return ""
	}
	return e.Type
}

func call[T any](ctx context.Context, wire vendorwire.Transport, apiKey, method, path string, payload any) (T, error) {
	var data T
	request := httpclient.Request{Method: method, URL: path, Body: payload, Header: http.Header{
		"Accept": {"application/json"}, "Authorization": {"Bearer " + apiKey},
	}}
	if payload != nil {
		request.Header.Set("Content-Type", "application/json")
	}
	response, err := wire.Do(ctx, request)
	if err != nil {
		if ctx.Err() != nil {
			return data, ctx.Err()
		}
		if response.Status >= 200 && response.Status < 300 {
			return data, badResponse()
		}
		var details struct{ Error apiError }
		_ = json.Unmarshal(response.Body, &details)
		return data, &Failure{Status: response.Status, Code: details.Error.safeType(apiKey), Cause: aivideo.ErrUpstream}
	}
	if json.Unmarshal(response.Body, &data) != nil {
		return data, badResponse()
	}
	return data, nil
}

type submitted struct {
	ID        string `json:"id"`
	CreatedAt string `json:"created_at"`
}

func (p *Provider) Generate(ctx context.Context, params aivideo.GenerateParams) (aivideo.Job, error) {
	cfg, wire, err := p.configuration()
	if err != nil {
		return aivideo.Job{}, err
	}
	input, err := generationInput(params, cfg.DefaultModel)
	if err != nil {
		return aivideo.Job{}, err
	}
	endpoint := textEndpoint
	if params.Image != nil {
		endpoint = imageEndpoint
		input.ImageURI, err = imageURI(ctx, cfg, wire, *params.Image)
		if err != nil {
			return aivideo.Job{}, err
		}
	}
	response, err := call[submitted](ctx, wire, cfg.APIKey, http.MethodPost, "/v2/"+endpoint, input)
	if err != nil {
		return aivideo.Job{}, err
	}
	if _, ok := encodeID(response.ID); !ok {
		return aivideo.Job{}, badResponse()
	}
	return aivideo.Job{ID: "ltx/" + endpoint + "/" + input.Model + "/" + response.ID, Model: input.Model, CreatedAt: response.CreatedAt}, nil
}

var dotSegment = regexp.MustCompile(`(?i)^(?:\.|%2e){1,2}$`)

func encodeID(id string) (string, bool) {
	if id == "" || len(id) > 2048 || strings.ContainsAny(id, "?#\\\r\n\t\x00") {
		return "", false
	}
	segments := strings.Split(id, "/")
	for i, segment := range segments {
		if segment == "" || dotSegment.MatchString(segment) {
			return "", false
		}
		segments[i] = url.PathEscape(segment)
	}
	return strings.Join(segments, "/"), true
}

type statusResponse struct {
	Status      aivideo.State `json:"status"`
	CreatedAt   string        `json:"created_at"`
	CompletedAt string        `json:"completed_at"`
	Result      struct {
		URL string `json:"video_url"`
	} `json:"result"`
	Error apiError `json:"error"`
}

func (p *Provider) GetStatus(ctx context.Context, id string) (aivideo.JobStatus, error) {
	cfg, wire, err := p.configuration()
	if err != nil {
		return aivideo.JobStatus{}, err
	}
	parts := strings.SplitN(id, "/", 4)
	if len(parts) != 4 || parts[0] != "ltx" || (parts[1] != textEndpoint && parts[1] != imageEndpoint) || !slices.Contains(models, parts[2]) {
		return aivideo.JobStatus{}, badInput()
	}
	tail, valid := encodeID(parts[3])
	if !valid {
		return aivideo.JobStatus{}, badInput()
	}
	response, err := call[statusResponse](ctx, wire, cfg.APIKey, http.MethodGet, "/v2/"+parts[1]+"/"+tail, nil)
	if err != nil {
		return aivideo.JobStatus{}, err
	}
	result := aivideo.JobStatus{ID: id, Status: response.Status, Model: parts[2], CreatedAt: response.CreatedAt, CompletedAt: response.CompletedAt}
	switch response.Status {
	case aivideo.Pending, aivideo.Processing:
	case aivideo.Completed:
		target, err := url.Parse(response.Result.URL)
		if err != nil || target.Hostname() == "" || target.User != nil || (target.Scheme != "https" && target.Scheme != "http") {
			return aivideo.JobStatus{}, badResponse()
		}
		result.Result = &aivideo.Result{URL: response.Result.URL, MIMEType: "video/mp4"}
	case aivideo.Failed:
		message := strings.TrimSpace(response.Error.Message)
		if message == "" || len(message) > 500 || strings.ContainsAny(message, "\r\n\x00") || strings.Contains(message, cfg.APIKey) {
			message = "LTX video generation failed."
		}
		result.Error = &aivideo.JobError{Type: response.Error.safeType(cfg.APIKey), Message: message}
	default:
		return aivideo.JobStatus{}, badResponse()
	}
	return result, nil
}
