// Package systemone translates typed questions to Jev-compatible services.
package systemone

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"math"
	"net/http"
	"os"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/http/nethttp"
	"github.com/molecule-dev/molecule/go/core/aidecisions"
	"github.com/molecule-dev/molecule/go/core/httpclient"
	"github.com/molecule-dev/molecule/go/core/secrets"
	"github.com/molecule-dev/molecule/go/internal/vendorwire"
)

type Config struct {
	APIKey, BaseURL, Model string
	Timeout                time.Duration
	HTTP                   httpclient.Client
	Headers                func(context.Context) (http.Header, error)
}

type ImageFormat uint8

const (
	TextOnly ImageFormat = iota
	DataURL
	InternImage
	LiquidImage
)

type Profile struct {
	Name, BaseURL, BaseURLEnv, APIKeyEnv, Model, Path string
	RequiresKey, OmitModel                            bool
	Timeout                                           time.Duration
	MaxQuestions, MaxChoices, MinLevels, MaxLevels    int
	ImageFormat                                       ImageFormat
	MaxImages, MaxImageBytes, MaxTotalImageBytes      int
	AllowGIF                                          bool
	TextModel                                         string
	MaxRequestBytes                                   int
	SecretDefinitions                                 func() []secrets.Definition
}

type Provider struct {
	config  Config
	profile Profile
}

var _ aidecisions.Provider = (*Provider)(nil)

func New(config Config, profile Profile) *Provider {
	return &Provider{config: config, profile: profile}
}

func (p *Provider) Name() string     { return p.profile.Name }
func (*Provider) String() string     { return "AI decisions HTTP provider" }
func (p *Provider) GoString() string { return p.String() }

func (p *Provider) SecretDefinitions() []secrets.Definition {
	if p.profile.SecretDefinitions == nil {
		return nil
	}
	return p.profile.SecretDefinitions()
}

type wireQuestion struct {
	Type         string `json:"type"`
	Instructions string `json:"instructions"`
	Criteria     any    `json:"criteria,omitempty"`
}

type wireRequest struct {
	Model     string                  `json:"model,omitempty"`
	State     json.RawMessage         `json:"state"`
	Questions map[string]wireQuestion `json:"questions"`
	Images    []any                   `json:"images,omitempty"`
}

type Distribution struct {
	Choice        string             `json:"choice"`
	Score         *float64           `json:"score"`
	Noul          *float64           `json:"noul"`
	Probabilities map[string]float64 `json:"probabilities"`
}

type wireResponse struct {
	Model   string                   `json:"model"`
	Answers map[string]*Distribution `json:"answers"`
	Usage   *struct {
		InputTokens  int `json:"input_tokens"`
		OutputTokens int `json:"output_tokens"`
	} `json:"usage"`
}

func first(values ...string) string {
	for _, value := range values {
		if value != "" {
			return value
		}
	}
	return ""
}

func (p *Provider) Decide(ctx context.Context, input aidecisions.Input) (aidecisions.Result, error) {
	if err := input.Validate(); err != nil {
		return aidecisions.Result{}, err
	}
	profile := p.profile
	if profile.MaxChoices < 0 || profile.MaxLevels < 0 {
		return aidecisions.Result{}, aidecisions.ErrInput
	}
	model := first(input.Model, p.config.Model, profile.Model)
	request := wireRequest{Model: model, State: input.State, Questions: make(map[string]wireQuestion, len(input.Questions))}
	if profile.OmitModel {
		request.Model = ""
	}
	if profile.MaxQuestions > 0 && len(input.Questions) > profile.MaxQuestions {
		return aidecisions.Result{}, aidecisions.ErrInput
	}
	for id, question := range input.Questions {
		wire, err := questionBody(question, profile)
		if err != nil {
			return aidecisions.Result{}, err
		}
		request.Questions[id] = wire
	}
	if len(input.Images) != 0 {
		if profile.ImageFormat == TextOnly || profile.TextModel != "" && profile.TextModel == model || len(input.Images) > profile.MaxImages {
			return aidecisions.Result{}, aidecisions.ErrImages
		}
		var err error
		request.Images, err = imageBody(input.Images, profile)
		if err != nil {
			return aidecisions.Result{}, err
		}
	}
	limit := profile.MaxRequestBytes
	if limit == 0 {
		limit = 48 << 20
	}
	if len(request.State) > limit {
		return aidecisions.Result{}, aidecisions.ErrInput
	}
	body, err := json.Marshal(request)
	if err != nil || len(body) > limit {
		return aidecisions.Result{}, aidecisions.ErrInput
	}
	timeout := p.config.Timeout
	if timeout == 0 {
		timeout = profile.Timeout
	}
	if timeout == 0 {
		timeout = 30 * time.Second
	}
	if timeout < 0 {
		return aidecisions.Result{}, aidecisions.ErrInput
	}
	ctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	key := first(p.config.APIKey, os.Getenv(profile.APIKeyEnv))
	if profile.RequiresKey && strings.TrimSpace(key) == "" {
		secretSettings := secrets.New(nil)
		if err := secretSettings.Register(p.SecretDefinitions()...); err != nil {
			return aidecisions.Result{}, err
		}
		return aidecisions.Result{}, secretSettings.NotConfigured(profile.APIKeyEnv, "AI decisions")
	}
	base := first(p.config.BaseURL, os.Getenv(profile.BaseURLEnv), profile.BaseURL)
	client := p.config.HTTP
	if client == nil {
		client, err = nethttp.New(nethttp.Config{BaseURL: base, Timeout: timeout, MaxResponseBytes: 4 << 20, RejectRedirects: true})
		if err != nil {
			return aidecisions.Result{}, aidecisions.ErrInput
		}
	}
	transport, err := vendorwire.New(base, timeout, client)
	if err != nil {
		return aidecisions.Result{}, aidecisions.ErrInput
	}
	headers := http.Header{"Content-Type": {"application/json"}, "Accept": {"application/json"}}
	if key != "" {
		if strings.ContainsAny(key, "\x00\r\n") {
			return aidecisions.Result{}, aidecisions.ErrInput
		}
		headers.Set("Authorization", "Bearer "+key)
	}
	if p.config.Headers != nil {
		additional, err := p.config.Headers(ctx)
		if err != nil {
			return aidecisions.Result{}, aidecisions.ErrInput
		}
		for name, values := range additional {
			headers[http.CanonicalHeaderKey(name)] = slices.Clone(values)
		}
	}
	response, err := vendorwire.RequestJSONWithBackoff[wireResponse](ctx, transport,
		httpclient.Request{Method: http.MethodPost, URL: profile.Path, Header: headers, Body: body}, 4, retryable, retryDelay)
	if err != nil {
		var failure *vendorwire.Failure
		if errors.As(err, &failure) {
			if failure.Status >= 200 && failure.Status < 300 {
				return aidecisions.Result{}, aidecisions.ErrResponse
			}
			if failure.Status >= 300 {
				return aidecisions.Result{}, &aidecisions.ProviderError{Status: failure.Status, Cause: err}
			}
		}
		return aidecisions.Result{}, err
	}
	result := aidecisions.Result{Answers: make(map[string]aidecisions.Answer, len(input.Questions)), Model: response.Model}
	if response.Usage != nil {
		result.Usage = &aidecisions.Usage{InputTokens: max(0, response.Usage.InputTokens), OutputTokens: max(0, response.Usage.OutputTokens)}
	}
	for id, question := range input.Questions {
		answer, err := Normalize(question, response.Answers[id], input.MinConfidence)
		if err != nil {
			return aidecisions.Result{}, err
		}
		result.Answers[id] = answer
	}
	return result, nil
}

func questionBody(question aidecisions.Question, profile Profile) (wireQuestion, error) {
	wire := wireQuestion{Type: string(question.Kind()), Instructions: question.Instructions()}
	switch question.Kind() {
	case aidecisions.KindChoice:
		options := question.Options()
		if profile.MaxChoices > 0 && len(options) > profile.MaxChoices {
			return wireQuestion{}, aidecisions.ErrInput
		}
		criteria := make(map[string]string, len(options))
		for _, option := range options {
			criteria[option.Label] = option.Description
		}
		wire.Criteria = criteria
	case aidecisions.KindScore:
		levels := question.Levels()
		if len(levels) < profile.MinLevels || profile.MaxLevels > 0 && len(levels) > profile.MaxLevels {
			return wireQuestion{}, aidecisions.ErrInput
		}
		wire.Criteria = levels
	case aidecisions.KindYesNo:
		wire.Type = "noul"
		yes, no := question.YesNoCriteria()
		criteria := make(map[string]string, 2)
		if yes != "" {
			criteria["true"] = yes
		}
		if no != "" {
			criteria["false"] = no
		}
		if len(criteria) > 0 {
			wire.Criteria = criteria
		}
	}
	return wire, nil
}

func imageBody(images []aidecisions.Image, profile Profile) ([]any, error) {
	var total int
	wire := make([]any, 0, len(images))
	for _, image := range images {
		kind := http.DetectContentType(image.Data)
		if kind != image.MIMEType || len(image.Data) > profile.MaxImageBytes || len(image.Data) > profile.MaxTotalImageBytes-total ||
			kind != "image/png" && kind != "image/jpeg" && kind != "image/webp" && !(kind == "image/gif" && profile.AllowGIF) {
			return nil, aidecisions.ErrImages
		}
		total += len(image.Data)
		encoded := base64.StdEncoding.EncodeToString(image.Data)
		switch profile.ImageFormat {
		case DataURL:
			wire = append(wire, "data:"+kind+";base64,"+encoded)
		case InternImage:
			wire = append(wire, map[string]string{"type": kind, "data": encoded})
		case LiquidImage:
			wire = append(wire, map[string]string{"content_type": kind, "base64": encoded})
		}
	}
	return wire, nil
}

func retryable(response httpclient.Response) bool {
	switch response.Status {
	case http.StatusTooManyRequests, http.StatusBadGateway, http.StatusServiceUnavailable, http.StatusGatewayTimeout, 529:
		return true
	default:
		return false
	}
}

func retryDelay(attempt int, response httpclient.Response) time.Duration {
	value := strings.TrimSpace(response.Header.Get("Retry-After"))
	seconds, err := strconv.ParseFloat(value, 64)
	if err == nil && seconds > 0 && !math.IsInf(seconds, 0) {
		return time.Duration(min(seconds, 10) * float64(time.Second))
	}
	return 250 * time.Millisecond << attempt
}
