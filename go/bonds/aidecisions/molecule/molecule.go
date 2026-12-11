// Package molecule calls the hosted Molecule AI decisions service.
package molecule

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/molecule-dev/molecule/go/core/aidecisions"
	"github.com/molecule-dev/molecule/go/internal/hostedwire"
	"github.com/molecule-dev/molecule/go/internal/systemone"
	"github.com/molecule-dev/molecule/go/internal/wiretext"
)

const (
	DefaultServicesURL = hostedwire.DefaultServicesURL
	MaxStateChars      = 100_000
	MaxStateJSONBytes  = 200_000
	MaxQuestions       = 10
	MaxImages          = 3
	MaxImageBytes      = 2 << 20
)

type Config = hostedwire.Config

type Provider struct{ service hostedwire.Client }

// ServiceError reports a hosted refusal with a stable key and operator guidance.
type ServiceError struct {
	Status   int
	ErrorKey string
	cause    *hostedwire.ServiceError
}

func (e *ServiceError) Error() string {
	failure := hostedwire.ServiceError{Status: e.Status, Key: e.ErrorKey}
	message := failure.Error()
	switch e.Status {
	case http.StatusUnauthorized:
		message += ". Configure a molecule.dev project key with the broker or broker:ai-decisions scope."
	case http.StatusPaymentRequired:
		message += ". The included allowance is exhausted. Enable usage billing or bond another AI decisions provider."
	case http.StatusRequestEntityTooLarge:
		message += ". The state, questions or images exceed the hosted limits."
	case http.StatusTooManyRequests:
		message += ". Slow down and retry."
	case http.StatusServiceUnavailable:
		message += ". The hosted service is paused. Retry after the service is available."
	}
	return message
}

func (e *ServiceError) Unwrap() error { return e.cause }

func refused(cause *hostedwire.ServiceError) *ServiceError {
	return &ServiceError{Status: cause.Status, ErrorKey: cause.Key, cause: cause}
}

var _ aidecisions.Provider = (*Provider)(nil)

func New(config Config) (*Provider, error) {
	if config.Timeout == 0 {
		config.Timeout = 30 * time.Second
	}
	client, err := hostedwire.NewClient(config, 4<<20)
	if err != nil {
		return nil, err
	}
	return &Provider{service: client}, nil
}

func (*Provider) Name() string       { return "molecule" }
func (*Provider) String() string     { return "Molecule hosted AI decisions provider" }
func (p *Provider) GoString() string { return p.String() }

func invalid() error {
	return refused(&hostedwire.ServiceError{Status: http.StatusBadRequest, Key: "hostedServices.error.invalidInput"})
}

func tooLarge() error {
	return refused(&hostedwire.ServiceError{Status: http.StatusRequestEntityTooLarge, Key: "hostedServices.error.inputTooLarge"})
}

func (p *Provider) Decide(ctx context.Context, input aidecisions.Input) (aidecisions.Result, error) {
	if err := input.Validate(); err != nil {
		return aidecisions.Result{}, invalid()
	}
	state := bytes.TrimSpace(input.State)
	if len(state) > MaxStateJSONBytes || len(input.Questions) > MaxQuestions || len(input.Images) > MaxImages {
		return aidecisions.Result{}, tooLarge()
	}
	if state[0] == '"' {
		var text string
		if json.Unmarshal(state, &text) != nil {
			return aidecisions.Result{}, invalid()
		}
		if _, truncated := wiretext.Prefix(text, MaxStateChars); truncated {
			return aidecisions.Result{}, tooLarge()
		}
	}
	for _, image := range input.Images {
		if len(image.Data) > MaxImageBytes {
			return aidecisions.Result{}, tooLarge()
		}
		if http.DetectContentType(image.Data) != image.MIMEType || !strings.HasPrefix(image.MIMEType, "image/") {
			return aidecisions.Result{}, invalid()
		}
	}
	input.Model = ""
	wire, err := hostedwire.Post[struct {
		Model   string                     `json:"model"`
		Usage   *aidecisions.Usage         `json:"usage"`
		Answers map[string]json.RawMessage `json:"answers"`
	}](ctx, p.service, "/ai-decisions/decide", input)
	if err != nil {
		var failure *hostedwire.ServiceError
		if errors.As(err, &failure) {
			return aidecisions.Result{}, refused(failure)
		}
		return aidecisions.Result{}, err
	}
	result := aidecisions.Result{Answers: make(map[string]aidecisions.Answer, len(input.Questions)), Model: wire.Model, Usage: wire.Usage}
	for id, question := range input.Questions {
		result.Answers[id], err = answer(question, wire.Answers[id], input.MinConfidence)
		if err != nil {
			return aidecisions.Result{}, err
		}
	}
	return result, nil
}

func answer(question aidecisions.Question, raw json.RawMessage, floor *float64) (aidecisions.Answer, error) {
	var data struct {
		Kind          aidecisions.Kind `json:"type"`
		Probabilities json.RawMessage  `json:"probabilities"`
		Choice        string           `json:"choice"`
		Probability   *float64         `json:"probability"`
		Score         *float64         `json:"score"`
		Level         *int             `json:"level"`
		Answer        *bool            `json:"answer"`
		Confidence    *float64         `json:"confidence"`
		LowConfidence *bool            `json:"lowConfidence"`
	}
	if json.Unmarshal(raw, &data) != nil || data.Kind != question.Kind() {
		return nil, aidecisions.ErrResponse
	}
	result := systemone.Distribution{Choice: data.Choice, Score: data.Score, Noul: data.Probability}
	switch question.Kind() {
	case aidecisions.KindChoice:
		if json.Unmarshal(data.Probabilities, &result.Probabilities) != nil {
			return nil, aidecisions.ErrResponse
		}
	case aidecisions.KindScore:
		var values []float64
		if json.Unmarshal(data.Probabilities, &values) != nil || len(values) != len(question.Levels()) {
			return nil, aidecisions.ErrResponse
		}
		result.Probabilities = make(map[string]float64, len(values))
		for i, value := range values {
			result.Probabilities[strconv.Itoa(i)] = value
		}
	}
	normalized, err := systemone.Normalize(question, &result, floor)
	if err != nil {
		return nil, err
	}
	if data.Confidence != nil && (*data.Confidence < 0 || *data.Confidence > 1) {
		return nil, aidecisions.ErrResponse
	}
	applyConfidence := func(base *aidecisions.AnswerBase) {
		if data.Confidence != nil {
			base.Confidence = *data.Confidence
			if floor != nil && data.LowConfidence == nil {
				low := base.Confidence < *floor
				base.LowConfidence = &low
			}
		}
		if data.LowConfidence != nil {
			base.LowConfidence = data.LowConfidence
		}
	}
	switch value := normalized.(type) {
	case aidecisions.ChoiceAnswer:
		applyConfidence(&value.AnswerBase)
		return value, nil
	case aidecisions.ScoreAnswer:
		if data.Level != nil {
			if *data.Level < 0 || *data.Level >= len(value.Probabilities) {
				return nil, aidecisions.ErrResponse
			}
			value.Level = *data.Level
		}
		applyConfidence(&value.AnswerBase)
		return value, nil
	case aidecisions.YesNoAnswer:
		if data.Answer != nil {
			value.Answer = *data.Answer
		}
		applyConfidence(&value.AnswerBase)
		return value, nil
	}
	return nil, aidecisions.ErrResponse
}
