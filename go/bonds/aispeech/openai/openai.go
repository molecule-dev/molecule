// Package openai implements OpenAI speech, transcription, and translation.
package openai

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"math"
	"mime/multipart"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/http/nethttp"
	"github.com/molecule-dev/molecule/go/core/aispeech"
	"github.com/molecule-dev/molecule/go/core/httpclient"
	"github.com/molecule-dev/molecule/go/core/secrets"
	"github.com/molecule-dev/molecule/go/internal/vendorwire"
)

var (
	ErrInput       = errors.New("openai speech: invalid audio or speech options")
	ErrResponse    = errors.New("openai speech: invalid provider response")
	ErrUnsupported = errors.New("openai speech: unsupported capability for the selected operation")
	formats        = map[string]string{"mp3": "audio/mpeg", "opus": "audio/opus", "aac": "audio/aac", "flac": "audio/flac", "wav": "audio/wav", "pcm": "audio/pcm"}
)

type Config struct {
	APIKey                            string `json:"-"`
	BaseURL                           string `json:"-"`
	TTSModel, STTModel, Voice, Format string
	Speed                             float64
	Timeout                           time.Duration
	HTTP                              httpclient.Client `json:"-"`
}

func (Config) String() string     { return "OpenAI speech configuration" }
func (c Config) GoString() string { return c.String() }

// SecretDefinitions describes the required environment credential.
func SecretDefinitions() []secrets.Definition {
	required := true
	return []secrets.Definition{{
		Key: "OPENAI_API_KEY", Description: "OpenAI API key for speech, transcription and translation.",
		HelpURL: "https://platform.openai.com/api-keys", Required: &required,
	}}
}

type Provider struct {
	wire   vendorwire.Transport
	token  string
	tts    string
	stt    string
	voice  string
	format string
	speed  float64
}

var _ aispeech.Synthesizer = (*Provider)(nil)
var _ aispeech.Transcriber = (*Provider)(nil)
var _ aispeech.Translator = (*Provider)(nil)

func New(cfg Config) (*Provider, error) {
	if cfg.APIKey == "" {
		cfg.APIKey = os.Getenv("OPENAI_API_KEY")
	}
	if cfg.APIKey == "" || strings.ContainsAny(cfg.APIKey, "\x00\r\n") {
		return nil, errors.New("openai speech: API key is required")
	}
	if cfg.BaseURL == "" {
		cfg.BaseURL = os.Getenv("OPENAI_BASE_URL")
	}
	if cfg.BaseURL == "" {
		cfg.BaseURL = "https://api.openai.com"
	}
	if strings.HasSuffix(strings.TrimRight(cfg.BaseURL, "/"), "/v1") {
		cfg.BaseURL = strings.TrimSuffix(strings.TrimRight(cfg.BaseURL, "/"), "/v1")
	}
	if cfg.HTTP == nil {
		var err error
		cfg.HTTP, err = nethttp.New(nethttp.Config{BaseURL: cfg.BaseURL, Timeout: cfg.Timeout, MaxResponseBytes: 32 << 20, RejectRedirects: true})
		if err != nil {
			return nil, err
		}
	}
	wire, err := vendorwire.New(cfg.BaseURL, cfg.Timeout, cfg.HTTP)
	if err != nil {
		return nil, err
	}
	if cfg.Speed == 0 {
		cfg.Speed = 1
	}
	return &Provider{wire: wire, token: cfg.APIKey, tts: fallback(cfg.TTSModel, "tts-1"), stt: fallback(cfg.STTModel, "whisper-1"),
		voice: fallback(cfg.Voice, "alloy"), format: fallback(cfg.Format, "mp3"), speed: cfg.Speed}, nil
}

func (*Provider) Name() string       { return "openai" }
func (*Provider) String() string     { return "OpenAI speech provider" }
func (p *Provider) GoString() string { return p.String() }

func (p *Provider) Synthesize(ctx context.Context, options aispeech.Synthesis) (aispeech.Synthesized, error) {
	format, speed := fallback(options.ResponseFormat, p.format), p.speed
	if options.Speed != nil {
		speed = *options.Speed
	}
	mediaType := formats[format]
	if strings.TrimSpace(options.Input) == "" || len(options.Input) > 16000 || mediaType == "" || math.IsNaN(speed) || speed < 0.25 || speed > 4 {
		return aispeech.Synthesized{}, ErrInput
	}
	input := struct {
		Model        string  `json:"model"`
		Voice        string  `json:"voice"`
		Input        string  `json:"input"`
		Response     string  `json:"response_format"`
		Speed        float64 `json:"speed"`
		Instructions string  `json:"instructions,omitempty"`
	}{fallback(options.Model, p.tts), fallback(options.Voice, p.voice), options.Input, format, speed, options.Instructions}
	response, err := p.call(ctx, "/v1/audio/speech", "application/json", input)
	if err != nil {
		return aispeech.Synthesized{}, err
	}
	if len(response.Body) == 0 {
		return aispeech.Synthesized{}, ErrResponse
	}
	return aispeech.Synthesized{Audio: response.Body, ContentType: mediaType}, nil
}

func (p *Provider) Transcribe(ctx context.Context, options aispeech.Transcription) (aispeech.Transcript, error) {
	if options.Diarize || options.MaxSpeakers != 0 {
		return aispeech.Transcript{}, ErrUnsupported
	}
	if options.TimestampGranularity != "" && !slices.Contains([]string{"word", "segment", "both"}, options.TimestampGranularity) {
		return aispeech.Transcript{}, ErrInput
	}
	return p.audioToText(ctx, "/v1/audio/transcriptions", options.AudioInput, options.Language, options.TimestampGranularity)
}

func (p *Provider) Translate(ctx context.Context, options aispeech.AudioInput) (aispeech.Transcript, error) {
	result, err := p.audioToText(ctx, "/v1/audio/translations", options, "", "")
	result.Words = nil
	return result, err
}

func (p *Provider) audioToText(ctx context.Context, path string, input aispeech.AudioInput, language, timestamps string) (aispeech.Transcript, error) {
	format := fallback(input.ResponseFormat, "verbose_json")
	filename := fallback(input.Filename, "audio.wav")
	if len(input.Audio) == 0 || len(input.Audio) > 25<<20 || filepath.Base(filename) != filename || strings.ContainsAny(filename, "\\\x00\r\n") ||
		!slices.Contains([]string{"json", "verbose_json", "text", "srt", "vtt"}, format) {
		return aispeech.Transcript{}, ErrInput
	}
	var body bytes.Buffer
	writer := multipart.NewWriter(&body)
	file, err := writer.CreateFormFile("file", filename)
	if err != nil {
		return aispeech.Transcript{}, ErrInput
	}
	if _, err := file.Write(input.Audio); err != nil {
		return aispeech.Transcript{}, ErrInput
	}
	fields := [][2]string{{"model", fallback(input.Model, p.stt)}, {"response_format", format}}
	if language != "" {
		fields = append(fields, [2]string{"language", language})
	}
	if input.Prompt != "" {
		fields = append(fields, [2]string{"prompt", input.Prompt})
	}
	if input.Temperature != nil {
		if t := *input.Temperature; math.IsNaN(t) || t < 0 || t > 1 {
			return aispeech.Transcript{}, ErrInput
		}
		fields = append(fields, [2]string{"temperature", strconv.FormatFloat(*input.Temperature, 'f', -1, 64)})
	}
	for _, unit := range []string{"word", "segment"} {
		if timestamps == unit || timestamps == "both" {
			fields = append(fields, [2]string{"timestamp_granularities[]", unit})
		}
	}
	for _, pair := range fields {
		if err := writer.WriteField(pair[0], pair[1]); err != nil {
			return aispeech.Transcript{}, ErrInput
		}
	}
	if err := writer.Close(); err != nil {
		return aispeech.Transcript{}, ErrInput
	}
	response, err := p.call(ctx, path, writer.FormDataContentType(), body.Bytes())
	if err != nil {
		return aispeech.Transcript{}, err
	}
	if format == "text" || format == "srt" || format == "vtt" {
		return aispeech.Transcript{Text: string(response.Body)}, nil
	}
	var result *aispeech.Transcript
	if json.Unmarshal(response.Body, &result) != nil || result == nil {
		return aispeech.Transcript{}, ErrResponse
	}
	return *result, nil
}

func (p *Provider) call(ctx context.Context, path, content string, body any) (httpclient.Response, error) {
	request := httpclient.Request{Method: http.MethodPost, URL: path, Body: body,
		Header: http.Header{"Authorization": {"Bearer " + p.token}, "Content-Type": {content}}}
	const maxRetries = 3
	for attempt := 0; ; attempt++ {
		response, err := p.wire.Do(ctx, request)
		if err == nil || attempt == maxRetries || !retryable(response.Status) {
			return response, err
		}
		delay := time.Second << attempt
		if hint := vendorwire.RetryAfter(response.Header.Get("Retry-After"), time.Now()); hint != nil {
			delay = min(*hint, time.Minute)
		}
		timer := time.NewTimer(delay)
		select {
		case <-timer.C:
		case <-ctx.Done():
			timer.Stop()
			return httpclient.Response{}, ctx.Err()
		}
	}
}

func retryable(status int) bool {
	return status == http.StatusTooManyRequests || status == http.StatusServiceUnavailable || status == 529
}

func fallback(value, defaultValue string) string {
	if value == "" {
		return defaultValue
	}
	return value
}
