// Package molecule implements the hosted Molecule speech service.
package molecule

import (
	"context"
	"math"
	"net/http"
	"strings"
	"time"
	"unicode/utf16"
	"unicode/utf8"

	"github.com/molecule-dev/molecule/go/core/aispeech"
	"github.com/molecule-dev/molecule/go/core/httpclient"
	"github.com/molecule-dev/molecule/go/internal/moleculewire"
)

const (
	DefaultServicesURL = moleculewire.DefaultServicesURL
	MaxSynthesizeChars = 4096
	MaxTranscribeBytes = 12 << 20
)

type ServiceError = moleculewire.Error

type Config struct {
	APIKey, ServicesURL, DefaultVoice, DefaultTTSModel string
	Client                                             httpclient.Client
	Timeout                                            time.Duration
}

type Provider struct {
	wire         moleculewire.Transport
	voice, model string
}

var (
	_ aispeech.Synthesizer = (*Provider)(nil)
	_ aispeech.Transcriber = (*Provider)(nil)
)

func New(cfg Config) (*Provider, error) {
	wire, err := moleculewire.New(moleculewire.Config{
		APIKey: cfg.APIKey, ServicesURL: cfg.ServicesURL, Timeout: cfg.Timeout, Client: cfg.Client,
	}, 120*time.Second, 24<<20)
	if err != nil {
		return nil, err
	}
	if cfg.DefaultVoice == "" {
		cfg.DefaultVoice = "alloy"
	}
	if cfg.DefaultTTSModel == "" {
		cfg.DefaultTTSModel = "tts-1"
	}
	return &Provider{wire: wire, voice: cfg.DefaultVoice, model: cfg.DefaultTTSModel}, nil
}

func (*Provider) Name() string       { return "molecule" }
func (*Provider) String() string     { return "Molecule hosted speech provider" }
func (p *Provider) GoString() string { return p.String() }

func tooLarge() error {
	return &ServiceError{Status: http.StatusRequestEntityTooLarge, ErrorKey: "hostedServices.error.inputTooLarge"}
}

func (p *Provider) Synthesize(ctx context.Context, input aispeech.Synthesis) (aispeech.Synthesized, error) {
	if len(input.Input) > 4*MaxSynthesizeChars || len(utf16.Encode([]rune(input.Input))) > MaxSynthesizeChars {
		return aispeech.Synthesized{}, tooLarge()
	}
	if strings.TrimSpace(input.Input) == "" || !utf8.ValidString(input.Input) ||
		input.Speed != nil && (*input.Speed <= 0 || math.IsNaN(*input.Speed) || math.IsInf(*input.Speed, 0)) {
		return aispeech.Synthesized{}, moleculewire.InvalidInput()
	}
	if input.Voice == "" {
		input.Voice = p.voice
	}
	if input.Model == "" {
		input.Model = p.model
	}
	payload := struct {
		Input  string   `json:"input"`
		Voice  string   `json:"voice"`
		Model  string   `json:"model"`
		Format string   `json:"responseFormat,omitempty"`
		Speed  *float64 `json:"speed,omitempty"`
	}{Input: input.Input, Voice: input.Voice, Model: input.Model, Format: input.ResponseFormat, Speed: input.Speed}
	result, err := moleculewire.Post[aispeech.Synthesized](ctx, p.wire, "/speech/synthesize", payload)
	if err != nil {
		return aispeech.Synthesized{}, err
	}
	if len(result.Audio) == 0 || result.ContentType == "" {
		return aispeech.Synthesized{}, moleculewire.UpstreamError()
	}
	return result, nil
}

func (p *Provider) Transcribe(ctx context.Context, input aispeech.Transcription) (aispeech.Transcript, error) {
	if len(input.Audio) > MaxTranscribeBytes {
		return aispeech.Transcript{}, tooLarge()
	}
	if len(input.Audio) == 0 || strings.ContainsAny(input.Filename, "\x00\r\n") {
		return aispeech.Transcript{}, moleculewire.InvalidInput()
	}
	payload := struct {
		Audio    []byte `json:"audio"`
		Filename string `json:"filename,omitempty"`
		Model    string `json:"model,omitempty"`
		Language string `json:"language,omitempty"`
		Prompt   string `json:"prompt,omitempty"`
	}{Audio: input.Audio, Filename: input.Filename, Model: input.Model, Language: input.Language, Prompt: input.Prompt}
	return moleculewire.Post[aispeech.Transcript](ctx, p.wire, "/speech/transcribe", payload)
}
