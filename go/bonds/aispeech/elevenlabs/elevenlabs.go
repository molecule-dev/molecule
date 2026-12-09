// Package elevenlabs implements ElevenLabs speech synthesis and voice metadata.
package elevenlabs

import (
	"context"
	"errors"
	"io"
	"math"
	"net/http"
	"net/url"
	"os"
	"regexp"
	"strings"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/http/nethttp"
	"github.com/molecule-dev/molecule/go/core/aispeech"
	"github.com/molecule-dev/molecule/go/core/httpclient"
	"github.com/molecule-dev/molecule/go/core/secrets"
	"github.com/molecule-dev/molecule/go/internal/vendorwire"
)

var (
	ErrInput    = errors.New("elevenlabs: invalid speech options")
	ErrResponse = errors.New("elevenlabs: invalid audio response")
	voiceID     = regexp.MustCompile(`^[A-Za-z0-9_-]{1,128}$`)
	formats     = map[string]string{
		"mp3_44100_128": "audio/mpeg", "mp3_44100_192": "audio/mpeg", "mp3_22050_32": "audio/mpeg",
		"pcm_16000": "audio/pcm", "pcm_22050": "audio/pcm", "pcm_24000": "audio/pcm", "pcm_44100": "audio/pcm",
		"ulaw_8000": "audio/basic", "opus": "audio/opus", "aac": "audio/aac", "flac": "audio/flac",
	}
)

type Config struct {
	APIKey                 string `json:"-"`
	BaseURL                string `json:"-"`
	VoiceID, Model, Format string
	Stability, Similarity  *float64
	Timeout                time.Duration
	HTTP                   httpclient.Client `json:"-"`
}

func (Config) String() string     { return "ElevenLabs speech configuration" }
func (c Config) GoString() string { return c.String() }

// SecretDefinitions describes the required ElevenLabs deployment credential.
func SecretDefinitions() []secrets.Definition {
	required := true
	return []secrets.Definition{{
		Key: "ELEVENLABS_API_KEY", Description: "ElevenLabs API key for speech synthesis and voice discovery.",
		HelpURL: "https://elevenlabs.io/app/settings/api-keys", Required: &required,
	}}
}

type Provider struct {
	wire       vendorwire.Transport
	token      string
	voice      string
	model      string
	format     string
	stability  float64
	similarity float64
}

var _ aispeech.VoiceSynthesizer = (*Provider)(nil)
var _ aispeech.StreamingSynthesizer = (*Provider)(nil)

func New(cfg Config) (*Provider, error) {
	if cfg.APIKey == "" {
		cfg.APIKey = os.Getenv("ELEVENLABS_API_KEY")
	}
	if cfg.APIKey == "" || strings.ContainsAny(cfg.APIKey, "\x00\r\n") {
		return nil, errors.New("elevenlabs: API key is required")
	}
	if cfg.BaseURL == "" {
		cfg.BaseURL = os.Getenv("ELEVENLABS_BASE_URL")
	}
	base := fallback(cfg.BaseURL, "https://api.elevenlabs.io")
	if cfg.HTTP == nil {
		var err error
		cfg.HTTP, err = nethttp.New(nethttp.Config{BaseURL: base, Timeout: cfg.Timeout, MaxResponseBytes: 32 << 20, RejectRedirects: true})
		if err != nil {
			return nil, err
		}
	}
	wire, err := vendorwire.New(base, cfg.Timeout, cfg.HTTP)
	if err != nil {
		return nil, err
	}
	return &Provider{wire: wire, token: cfg.APIKey, voice: fallback(cfg.VoiceID, "JBFqnCBsd6RMkjVDRZzb"),
		model: fallback(cfg.Model, "eleven_multilingual_v2"), format: fallback(cfg.Format, "mp3_44100_128"),
		stability: number(cfg.Stability, 0.5), similarity: number(cfg.Similarity, 0.75)}, nil
}

func (*Provider) Name() string       { return "elevenlabs" }
func (*Provider) String() string     { return "ElevenLabs speech provider" }
func (p *Provider) GoString() string { return p.String() }

func (p *Provider) SynthesizeSpeech(ctx context.Context, input aispeech.Speech) (aispeech.Synthesized, error) {
	request, format, err := p.request(input, false)
	if err != nil {
		return aispeech.Synthesized{}, err
	}
	response, err := p.wire.DoWithRetry(ctx, request, http.StatusTooManyRequests, http.StatusServiceUnavailable)
	if err != nil {
		return aispeech.Synthesized{}, err
	}
	if len(response.Body) == 0 {
		return aispeech.Synthesized{}, ErrResponse
	}
	return aispeech.Synthesized{Audio: response.Body, ContentType: fallback(formats[format], "audio/mpeg")}, nil
}

func (p *Provider) SynthesizeStream(ctx context.Context, input aispeech.Speech) (io.ReadCloser, error) {
	request, _, err := p.request(input, true)
	if err != nil {
		return nil, err
	}
	response, err := p.wire.OpenWithRetry(ctx, request, http.StatusTooManyRequests, http.StatusServiceUnavailable)
	if err != nil {
		return nil, err
	}
	return response.Body, nil
}

func (p *Provider) ListVoices(ctx context.Context) ([]aispeech.Voice, error) {
	type row struct {
		ID       string            `json:"voice_id"`
		Name     string            `json:"name"`
		Category string            `json:"category"`
		Labels   map[string]string `json:"labels"`
		Preview  string            `json:"preview_url"`
	}
	response, err := vendorwire.RequestJSON[struct{ Voices []row }](ctx, p.wire, httpclient.Request{
		Method: http.MethodGet, URL: "/v1/voices", Header: http.Header{"Xi-Api-Key": {p.token}},
	}, 4, func(response httpclient.Response) bool { return response.Status == 429 || response.Status == 503 })
	if err != nil {
		return nil, err
	}
	result := make([]aispeech.Voice, 0, len(response.Voices))
	for _, voice := range response.Voices {
		if voice.ID != "" && voice.Name != "" {
			result = append(result, aispeech.Voice{ID: voice.ID, Name: voice.Name, Category: voice.Category, Labels: voice.Labels, PreviewURL: voice.Preview})
		}
	}
	return result, nil
}

func (p *Provider) request(input aispeech.Speech, streaming bool) (httpclient.Request, string, error) {
	voice, format := fallback(input.VoiceID, p.voice), fallback(input.OutputFormat, p.format)
	stability, similarity := number(input.Stability, p.stability), number(input.SimilarityBoost, p.similarity)
	if strings.TrimSpace(input.Text) == "" || len(input.Text) > 40000 || !voiceID.MatchString(voice) || !voiceID.MatchString(format) ||
		!inRange(stability, 0, 1) || !inRange(similarity, 0, 1) || !inRange(number(input.Style, 0), 0, 1) || !inRange(number(input.Speed, 1), 0.25, 4) {
		return httpclient.Request{}, "", ErrInput
	}
	type voiceSettings struct {
		Stability       float64  `json:"stability"`
		SimilarityBoost float64  `json:"similarity_boost"`
		Style           *float64 `json:"style,omitempty"`
		UseSpeakerBoost *bool    `json:"use_speaker_boost,omitempty"`
		Speed           *float64 `json:"speed,omitempty"`
	}
	payload := struct {
		Text         string        `json:"text"`
		Model        string        `json:"model_id"`
		Settings     voiceSettings `json:"voice_settings"`
		LanguageCode string        `json:"language_code,omitempty"`
	}{input.Text, fallback(input.Model, p.model), voiceSettings{stability, similarity, input.Style, input.UseSpeakerBoost, input.Speed}, input.LanguageCode}
	path := "/v1/text-to-speech/" + voice
	if streaming {
		path += "/stream"
	}
	return httpclient.Request{Method: http.MethodPost, URL: path, Query: url.Values{"output_format": {format}}, Body: payload,
		Header: http.Header{"Xi-Api-Key": {p.token}}}, format, nil
}

func inRange(value, min, max float64) bool { return !math.IsNaN(value) && value >= min && value <= max }

func number(value *float64, defaultValue float64) float64 {
	if value == nil {
		return defaultValue
	}
	return *value
}

func fallback(value, defaultValue string) string {
	if value == "" {
		return defaultValue
	}
	return value
}
