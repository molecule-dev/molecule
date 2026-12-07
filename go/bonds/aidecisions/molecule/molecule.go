// Package molecule calls the hosted Molecule AI decisions service.
package molecule

import (
	"bytes"
	"context"
	"encoding/json"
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
	return &hostedwire.ServiceError{Status: http.StatusBadRequest, Key: "hostedServices.error.invalidInput"}
}

func tooLarge() error {
	return &hostedwire.ServiceError{Status: http.StatusRequestEntityTooLarge, Key: "hostedServices.error.inputTooLarge"}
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
	return systemone.Normalize(question, &result, floor)
}
