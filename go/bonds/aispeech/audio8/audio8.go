// Package audio8 implements Audio8-ASR-Infinite's realtime speech protocol.
package audio8

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"os"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/coder/websocket"
	"github.com/molecule-dev/molecule/go/core/aispeech"
	"github.com/molecule-dev/molecule/go/internal/speechpcm"
	"github.com/molecule-dev/molecule/go/internal/speechrealtime"
)

const (
	DefaultRealtimeURL = "ws://127.0.0.1:18191/v1/realtime"
	DefaultTargetDelay = 480
	DefaultModel       = "audio8-asr-infinite"
)

var (
	ErrInput      = errors.New("audio8: unsupported language, delay or stream settings")
	ErrIncomplete = speechrealtime.ErrIncomplete
	errorCode     = regexp.MustCompile(`^[A-Za-z][A-Za-z0-9_-]{0,60}$`)
)

type Config struct {
	RealtimeURL, Model, DefaultLanguage string
	TargetDelayMS                       int
	ChunkDuration, FinalTimeout         time.Duration
	Client                              *http.Client
}

type Provider struct {
	config Config
}

var (
	_ aispeech.Transcriber          = (*Provider)(nil)
	_ aispeech.StreamingTranscriber = (*Provider)(nil)
)

type Error struct {
	Status int
	Code   string
}

func (*Error) Error() string { return "audio8: realtime transcription failed" }

func New(cfg Config) (*Provider, error) {
	if cfg.RealtimeURL == "" {
		cfg.RealtimeURL = os.Getenv("AUDIO8_REALTIME_URL")
		if cfg.RealtimeURL == "" {
			cfg.RealtimeURL = DefaultRealtimeURL
		}
	}
	address, err := speechrealtime.URL(cfg.RealtimeURL)
	if err != nil {
		return nil, err
	}
	cfg.RealtimeURL = address
	if cfg.Model == "" {
		cfg.Model = DefaultModel
	}
	cfg.DefaultLanguage, err = Language(cfg.DefaultLanguage, "en")
	if err != nil {
		return nil, err
	}
	if cfg.TargetDelayMS == 0 {
		cfg.TargetDelayMS = DefaultTargetDelay
		if raw := os.Getenv("AUDIO8_TARGET_DELAY_MS"); raw != "" {
			if cfg.TargetDelayMS, err = strconv.Atoi(raw); err != nil {
				return nil, ErrInput
			}
		}
	}
	if !ValidTargetDelay(cfg.TargetDelayMS) {
		return nil, ErrInput
	}
	if cfg.ChunkDuration == 0 {
		cfg.ChunkDuration = 100 * time.Millisecond
	}
	if cfg.FinalTimeout == 0 {
		cfg.FinalTimeout = 30 * time.Second
	}
	if cfg.ChunkDuration < time.Millisecond || cfg.ChunkDuration > 5*time.Second || cfg.FinalTimeout <= 0 {
		return nil, ErrInput
	}
	return &Provider{config: cfg}, nil
}

func (*Provider) Name() string     { return "audio8" }
func (*Provider) AppendOnly() bool { return false }

func Language(request, fallback string) (string, error) {
	if request == "" {
		request = fallback
	}
	request = strings.ToLower(request)
	if separator := strings.IndexAny(request, "-_"); separator > 0 {
		request = request[:separator]
	}
	if request != "en" && request != "zh" {
		return "", ErrInput
	}
	return request, nil
}

func ValidTargetDelay(ms int) bool {
	return ms >= 240 && ms <= 560 && (ms%80 == 0 || ms%120 == 0 || ms%160 == 0)
}

func (p *Provider) Transcribe(ctx context.Context, input aispeech.Transcription) (aispeech.Transcript, error) {
	language, err := Language(input.Language, p.config.DefaultLanguage)
	if err != nil {
		return aispeech.Transcript{}, err
	}
	audio, err := speechrealtime.WAVInput(input.Audio)
	if err != nil {
		return aispeech.Transcript{}, err
	}
	out := aispeech.Transcript{Language: language}
	err = p.Stream(ctx, audio, aispeech.StreamOptions{Language: language, Model: input.Model}, func(event aispeech.StreamEvent) error {
		if event.Type == aispeech.FinalTranscript {
			out.Text = event.Text
		}
		return nil
	})
	if err != nil {
		return aispeech.Transcript{}, err
	}
	return out, nil
}

func writeMessage(ctx context.Context, socket *websocket.Conn, input any) error {
	payload, err := json.Marshal(input)
	if err != nil {
		return ErrInput
	}
	return speechrealtime.Write(ctx, socket, websocket.MessageText, payload)
}

func (p *Provider) Stream(ctx context.Context, audio <-chan []byte, input aispeech.StreamOptions, emit func(aispeech.StreamEvent) error) error {
	if emit == nil {
		return ErrInput
	}
	language, err := Language(input.Language, p.config.DefaultLanguage)
	if err != nil {
		return err
	}
	model := input.Model
	if model == "" {
		model = p.config.Model
	}
	if len(model) > 256 || strings.ContainsAny(model, "\x00\r\n") {
		return ErrInput
	}
	blockBytes := int(time.Duration(speechpcm.TargetRate)*p.config.ChunkDuration/time.Second) * 2
	err = speechrealtime.Run(ctx, audio, input.SampleRate, speechrealtime.Config{
		URL: p.config.RealtimeURL, HTTPClient: p.config.Client, FinalTimeout: p.config.FinalTimeout, BlockBytes: blockBytes,
		Start: func(ctx context.Context, socket *websocket.Conn) error {
			if err := writeMessage(ctx, socket, map[string]any{
				"type": "session.update", "model": model, "language": language, "target_delay_ms": p.config.TargetDelayMS,
			}); err != nil {
				return err
			}
			return speechrealtime.Write(ctx, socket, websocket.MessageText, []byte(`{"type":"input_audio_buffer.commit","final":false}`))
		},
		SendBlock: func(ctx context.Context, socket *websocket.Conn, block []byte) error {
			payload := struct {
				Type  string `json:"type"`
				Audio []byte `json:"audio"`
			}{Type: "input_audio_buffer.append", Audio: block}
			return writeMessage(ctx, socket, payload)
		},
		Finish: func(ctx context.Context, socket *websocket.Conn) error {
			return speechrealtime.Write(ctx, socket, websocket.MessageText, []byte(`{"type":"input_audio_buffer.commit","final":true}`))
		},
		OnText: func(data []byte, committed bool) (bool, error) {
			var frame struct {
				Type, Text, Delta, Code string
				Error                   struct{ Code string }
			}
			if json.Unmarshal(data, &frame) != nil {
				return false, nil
			}
			switch frame.Type {
			case "transcription.delta":
				if frame.Delta != "" {
					return false, emit(aispeech.StreamEvent{Type: aispeech.PartialTranscript, Text: frame.Delta})
				}
			case "transcription.done":
				if !committed {
					return false, ErrIncomplete
				}
				return true, emit(aispeech.StreamEvent{Type: aispeech.FinalTranscript, Text: frame.Text})
			case "error":
				code := frame.Code
				if code == "" {
					code = frame.Error.Code
				}
				if !errorCode.MatchString(code) {
					code = ""
				}
				return false, &Error{Code: code}
			}
			return false, nil
		},
		OnClose: func(status websocket.StatusCode, _ bool) error {
			if status > 0 && status != websocket.StatusNormalClosure {
				return &Error{Status: int(status)}
			}
			return ErrIncomplete
		},
	})
	var network *speechrealtime.Error
	if errors.As(err, &network) {
		if network.Status == int(websocket.StatusNormalClosure) {
			return ErrIncomplete
		}
		return &Error{Status: network.Status}
	}
	return err
}
