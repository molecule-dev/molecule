// Package nemospeech calls a self-hosted NeMo-Speech.cpp server.
package nemospeech

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"mime/multipart"
	"net/http"
	"net/textproto"
	"os"
	"regexp"
	"sort"
	"strings"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/http/nethttp"
	"github.com/molecule-dev/molecule/go/core/aispeech"
	"github.com/molecule-dev/molecule/go/core/httpclient"
	"github.com/molecule-dev/molecule/go/internal/hostedwire"
	"github.com/molecule-dev/molecule/go/internal/speechpcm"
	"github.com/molecule-dev/molecule/go/internal/speechrealtime"
)

const (
	DefaultBaseURL      = "http://127.0.0.1:8080"
	DefaultTimeout      = 5 * time.Minute
	DefaultFinalTimeout = 30 * time.Second
	MaxSpeakers         = 8
)

var (
	ErrInput      = errors.New("nemo speech: invalid transcription settings")
	ErrIncomplete = speechrealtime.ErrIncomplete
	serverCode    = regexp.MustCompile(`^[a-z][a-z_]{0,62}$`)
	speakerNumber = regexp.MustCompile(`(?i)^(?:speaker[_\s-]?)?(\d+)$`)
)

type Config struct {
	BaseURL, APIKey, DefaultModel string
	Timeout, FinalTimeout         time.Duration
	Client                        httpclient.Client
	WebSocketClient               *http.Client
	SessionUpdate                 map[string]any
}

type Provider struct {
	baseURL, key, model   string
	timeout, finalTimeout time.Duration
	client                httpclient.Client
	socketClient          *http.Client
	update                []byte
}

var (
	_ aispeech.Transcriber          = (*Provider)(nil)
	_ aispeech.Diarizer             = (*Provider)(nil)
	_ aispeech.StreamingTranscriber = (*Provider)(nil)
)

type Error struct {
	Status int
	Code   string
}

func (e *Error) Error() string {
	if e.Status == 0 {
		return "nemo speech: service request failed"
	}
	return fmt.Sprintf("nemo speech: service request failed (HTTP %d)", e.Status)
}

func New(cfg Config) (*Provider, error) {
	if cfg.BaseURL == "" {
		cfg.BaseURL = os.Getenv("NEMO_SPEECH_URL")
		if cfg.BaseURL == "" {
			cfg.BaseURL = DefaultBaseURL
		}
	}
	if cfg.APIKey == "" {
		cfg.APIKey = os.Getenv("NEMO_SPEECH_API_KEY")
	}
	if cfg.Timeout < 0 || cfg.FinalTimeout < 0 || strings.ContainsAny(cfg.APIKey, "\x00\r\n") {
		return nil, ErrInput
	}
	if cfg.Timeout == 0 {
		cfg.Timeout = DefaultTimeout
	}
	if cfg.FinalTimeout == 0 {
		cfg.FinalTimeout = DefaultFinalTimeout
	}
	base, err := hostedwire.BaseURL(strings.TrimSuffix(strings.TrimRight(strings.TrimSpace(cfg.BaseURL), "/"), "/v1"))
	if err != nil {
		return nil, err
	}
	if cfg.Client == nil {
		cfg.Client, err = nethttp.New(nethttp.Config{BaseURL: base, Timeout: cfg.Timeout, MaxResponseBytes: 16 << 20, RejectRedirects: true})
		if err != nil {
			return nil, err
		}
	}
	var update []byte
	if cfg.SessionUpdate != nil {
		payload := make(map[string]any, len(cfg.SessionUpdate)+1)
		for key, value := range cfg.SessionUpdate {
			payload[key] = value
		}
		payload["type"] = "session.update"
		update, err = json.Marshal(payload)
		if err != nil || len(update) > 64<<10 {
			return nil, ErrInput
		}
	}
	return &Provider{baseURL: base, key: cfg.APIKey, model: cfg.DefaultModel, timeout: cfg.Timeout,
		finalTimeout: cfg.FinalTimeout, client: cfg.Client, socketClient: cfg.WebSocketClient, update: update}, nil
}

func (*Provider) Name() string       { return "nemo-speech" }
func (*Provider) String() string     { return "NeMo speech provider" }
func (p *Provider) GoString() string { return p.String() }
func (*Provider) AppendOnly() bool   { return false }

func (p *Provider) headers() http.Header {
	headers := make(http.Header)
	if p.key != "" {
		headers.Set("Authorization", "Bearer "+p.key)
	}
	return headers
}

type field struct{ name, value string }

func (p *Provider) postAudio(ctx context.Context, path string, raw []byte, options []field) ([]byte, error) {
	wav, err := speechpcm.TargetWAV(raw)
	if err != nil {
		return nil, err
	}
	var body bytes.Buffer
	form := multipart.NewWriter(&body)
	upload, err := form.CreatePart(textproto.MIMEHeader{
		"Content-Disposition": {`form-data; name="file"; filename="audio.wav"`},
		"Content-Type":        {"audio/wav"},
	})
	if err != nil {
		return nil, err
	}
	if _, err := upload.Write(wav); err != nil {
		return nil, err
	}
	for _, item := range options {
		if item.value != "" {
			if err := form.WriteField(item.name, item.value); err != nil {
				return nil, err
			}
		}
	}
	if err := form.Close(); err != nil {
		return nil, err
	}
	headers := p.headers()
	headers.Set("Content-Type", form.FormDataContentType())
	response, err := p.client.Do(ctx, httpclient.Request{
		Method: http.MethodPost, URL: p.baseURL + path, Body: body.Bytes(), Header: headers, Timeout: p.timeout,
	})
	if ctx.Err() != nil {
		return nil, ctx.Err()
	}
	if err != nil || response.Status < 200 || response.Status >= 300 {
		var rejected struct{ Error struct{ Type string } }
		_ = json.Unmarshal(response.Body, &rejected)
		code := rejected.Error.Type
		if !serverCode.MatchString(code) {
			code = ""
		}
		return nil, &Error{Status: response.Status, Code: code}
	}
	return response.Body, nil
}

type rawWord struct {
	Word       string
	Start, End float64
	Speaker    json.RawMessage
}

func speaker(raw json.RawMessage) string {
	var name string
	if err := json.Unmarshal(raw, &name); err != nil {
		name = string(raw)
		if !speakerNumber.MatchString(name) {
			return ""
		}
	}
	name = strings.TrimSpace(name)
	if match := speakerNumber.FindStringSubmatch(name); len(match) == 2 {
		if number := strings.TrimLeft(match[1], "0"); number != "" {
			return "speaker_" + number
		}
		return "speaker_0"
	}
	return name
}

func wordsOf(raw []rawWord) []aispeech.Word {
	if raw == nil {
		return nil
	}
	words := make([]aispeech.Word, len(raw))
	for i, word := range raw {
		words[i] = aispeech.Word{Word: word.Word, Start: word.Start, End: word.End, Speaker: speaker(word.Speaker)}
	}
	return words
}

func segmentsOf(words []aispeech.Word) []aispeech.Segment {
	labeled := false
	var segments []aispeech.Segment
	for _, word := range words {
		labeled = labeled || word.Speaker != ""
		text := strings.TrimSpace(word.Word)
		if last := len(segments) - 1; last >= 0 && segments[last].Speaker == word.Speaker {
			segments[last].Text += " " + text
			segments[last].End = word.End
		} else {
			segments = append(segments, aispeech.Segment{ID: len(segments), Text: text, Start: word.Start, End: word.End, Speaker: word.Speaker})
		}
	}
	if !labeled {
		return nil
	}
	return segments
}

func (p *Provider) Transcribe(ctx context.Context, input aispeech.Transcription) (aispeech.Transcript, error) {
	format := input.ResponseFormat
	if format == "" {
		format = "verbose_json"
	}
	if input.MaxSpeakers < 0 || input.MaxSpeakers > MaxSpeakers || input.Diarize && format != "verbose_json" {
		return aispeech.Transcript{}, ErrInput
	}
	if input.Model == "" {
		input.Model = p.model
	}
	fields := []field{{"model", input.Model}, {"response_format", format}, {"language", input.Language}}
	if input.Diarize {
		fields = append(fields, field{"diarization", "true"})
	}
	data, err := p.postAudio(ctx, "/v1/audio/transcriptions", input.Audio, fields)
	if err != nil {
		return aispeech.Transcript{}, err
	}
	switch format {
	case "text", "srt", "vtt":
		return aispeech.Transcript{Text: string(data)}, nil
	}
	var decoded struct {
		Text  string
		Words []rawWord
	}
	if json.Unmarshal(data, &decoded) != nil {
		return aispeech.Transcript{}, &Error{Status: http.StatusBadGateway}
	}
	words := wordsOf(decoded.Words)
	return aispeech.Transcript{Text: decoded.Text, Words: words, Segments: segmentsOf(words)}, nil
}

func (p *Provider) Diarize(ctx context.Context, input aispeech.Diarization) ([]aispeech.SpeakerSegment, error) {
	if input.MaxSpeakers < 0 || input.MaxSpeakers > MaxSpeakers {
		return nil, ErrInput
	}
	data, err := p.postAudio(ctx, "/v1/audio/diarizations", input.Audio, nil)
	if err != nil {
		return nil, err
	}
	var decoded struct {
		Segments []struct {
			Start, End float64
			Speaker    json.RawMessage
		}
	}
	if json.Unmarshal(data, &decoded) != nil {
		return nil, &Error{Status: http.StatusBadGateway}
	}
	result := make([]aispeech.SpeakerSegment, len(decoded.Segments))
	for index, span := range decoded.Segments {
		who := speaker(span.Speaker)
		if who == "" {
			who = "speaker_unknown"
		}
		result[index] = aispeech.SpeakerSegment{Start: span.Start, End: span.End, Speaker: who}
	}
	sort.SliceStable(result, func(i, j int) bool { return result[i].Start < result[j].Start })
	return result, nil
}
