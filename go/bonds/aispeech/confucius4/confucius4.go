// Package confucius4 implements Confucius4-R2T2's realtime speech protocol.
package confucius4

import (
	"context"
	"encoding/json"
	"errors"
	"net"
	"net/http"
	"net/url"
	"os"
	"strings"
	"time"
	"unicode/utf16"
	"unicode/utf8"

	"github.com/coder/websocket"
	"github.com/molecule-dev/molecule/go/core/aispeech"
	"github.com/molecule-dev/molecule/go/internal/speechpcm"
	"github.com/molecule-dev/molecule/go/internal/speechrealtime"
	"github.com/molecule-dev/molecule/go/internal/uuid"
)

const (
	DefaultURL      = "ws://127.0.0.1:8272/asr_stream_api_v1"
	EndOfAudio      = "YOUDAO_ONETIME_ASR_STREAM_EOS"
	MaxPromptChars  = 4000
	CloseBadKey     = 4401
	blockBytes      = speechpcm.TargetRate * 160 * 2 / 1000
	maxSegmentBytes = 1 << 20
)

var (
	ErrInput      = errors.New("confucius4: invalid stream configuration")
	ErrIncomplete = speechrealtime.ErrIncomplete
)

type Config struct {
	URL, SecretKey, SystemPrompt, DefaultLanguage, Mode string
	UseVAD                                              bool
	Smooth                                              *bool
	FinalTimeout                                        time.Duration
	Client                                              *http.Client
}

type Provider struct {
	config Config
}

var (
	_ aispeech.Transcriber          = (*Provider)(nil)
	_ aispeech.StreamingTranscriber = (*Provider)(nil)
)

type Error struct{ Status int }

func (e *Error) Error() string {
	if e.Status == CloseBadKey {
		return "confucius4: server rejected its configured credential"
	}
	return "confucius4: realtime transcription failed"
}

func New(cfg Config) (*Provider, error) {
	if cfg.URL == "" {
		cfg.URL = os.Getenv("CONFUCIUS4_WS_URL")
		if cfg.URL == "" {
			cfg.URL = DefaultURL
		}
	}
	endpoint, err := speechrealtime.URL(cfg.URL)
	if err != nil {
		return nil, err
	}
	cfg.URL = endpoint
	if cfg.SecretKey == "" {
		cfg.SecretKey = os.Getenv("CONFUCIUS4_SECRET_KEY")
		if cfg.SecretKey == "" {
			target, _ := url.Parse(endpoint)
			host := target.Hostname()
			ip := net.ParseIP(host)
			if !strings.EqualFold(host, "localhost") && (ip == nil || !ip.IsLoopback()) {
				return nil, ErrInput
			}
			// The server's published development value is enabled only on loopback.
			cfg.SecretKey = "test" + "0102"
		}
	}
	if cfg.SystemPrompt == "" {
		cfg.SystemPrompt = os.Getenv("CONFUCIUS4_SYSTEM_PROMPT")
	}
	if cfg.DefaultLanguage == "" {
		cfg.DefaultLanguage = "zhen"
	}
	if cfg.Mode == "" {
		cfg.Mode = "slow"
	}
	if cfg.FinalTimeout == 0 {
		cfg.FinalTimeout = 30 * time.Second
	}
	if cfg.Smooth != nil {
		value := *cfg.Smooth
		cfg.Smooth = &value
	}
	if cfg.FinalTimeout <= 0 || len(cfg.SecretKey) > 8192 || strings.ContainsAny(cfg.SecretKey, "\x00\r\n") ||
		!validPrompt(cfg.SystemPrompt) || !validHint(cfg.Mode) || !validHint(cfg.DefaultLanguage) {
		return nil, ErrInput
	}
	return &Provider{config: cfg}, nil
}

func (*Provider) Name() string       { return "confucius4" }
func (*Provider) String() string     { return "Confucius4 speech provider" }
func (p *Provider) GoString() string { return p.String() }
func (*Provider) AppendOnly() bool   { return true }

func validHint(value string) bool {
	return len(value) <= 128 && !strings.ContainsAny(value, "\x00\r\n")
}

func validPrompt(value string) bool {
	return len(value) <= MaxPromptChars*4 && utf8.ValidString(value) && len(utf16.Encode([]rune(value))) <= MaxPromptChars
}

func (p *Provider) Transcribe(ctx context.Context, input aispeech.Transcription) (aispeech.Transcript, error) {
	audio, err := speechrealtime.WAVInput(input.Audio)
	if err != nil {
		return aispeech.Transcript{}, err
	}
	var text strings.Builder
	err = p.Stream(ctx, audio, aispeech.StreamOptions{Language: input.Language, Prompt: input.Prompt}, func(event aispeech.StreamEvent) error {
		if event.Type == aispeech.FinalTranscript {
			if len(event.Text) > maxSegmentBytes-text.Len() {
				return ErrInput
			}
			text.WriteString(event.Text)
		}
		return nil
	})
	if err != nil {
		return aispeech.Transcript{}, err
	}
	return aispeech.Transcript{Text: text.String()}, nil
}

func (p *Provider) Stream(ctx context.Context, audio <-chan []byte, input aispeech.StreamOptions, emit func(aispeech.StreamEvent) error) error {
	if input.Language == "" {
		input.Language = p.config.DefaultLanguage
	}
	if input.Prompt == "" {
		input.Prompt = p.config.SystemPrompt
	}
	if emit == nil || !validHint(input.Language) || !validPrompt(input.Prompt) {
		return ErrInput
	}
	header := struct {
		Channels     int    `json:"channels"`
		SampleRate   int    `json:"sample_rate"`
		RequestID    string `json:"requestId"`
		Language     string `json:"language"`
		UseVAD       bool   `json:"use_vad"`
		SecretKey    string `json:"secret_key"`
		Mode         string `json:"mode"`
		Smooth       *bool  `json:"smooth,omitempty"`
		SystemPrompt string `json:"system_prompt,omitempty"`
	}{Channels: 1, SampleRate: speechpcm.TargetRate, RequestID: uuid.New(), Language: input.Language,
		UseVAD: p.config.UseVAD, SecretKey: p.config.SecretKey, Mode: p.config.Mode, Smooth: p.config.Smooth, SystemPrompt: input.Prompt}
	configure, err := json.Marshal(header)
	if err != nil {
		return ErrInput
	}
	var segment strings.Builder
	settle := func() error {
		if segment.Len() == 0 {
			return nil
		}
		final := segment.String()
		segment.Reset()
		return emit(aispeech.StreamEvent{Type: aispeech.FinalTranscript, Text: final})
	}
	err = speechrealtime.Run(ctx, audio, input.SampleRate, speechrealtime.Config{
		URL: p.config.URL, HTTPClient: p.config.Client, FinalTimeout: p.config.FinalTimeout, BlockBytes: blockBytes,
		Start: func(ctx context.Context, socket *websocket.Conn) error {
			return speechrealtime.Write(ctx, socket, websocket.MessageText, configure)
		},
		SendBlock: func(ctx context.Context, socket *websocket.Conn, block []byte) error {
			return speechrealtime.Write(ctx, socket, websocket.MessageBinary, block)
		},
		Finish: func(ctx context.Context, socket *websocket.Conn) error {
			return speechrealtime.Write(ctx, socket, websocket.MessageText, []byte(EndOfAudio))
		},
		OnText: func(data []byte, _ bool) (bool, error) {
			var frame struct {
				Status string
				Msg    json.RawMessage
			}
			if json.Unmarshal(data, &frame) != nil {
				return false, nil
			}
			if frame.Status == "error" {
				return false, &Error{}
			}
			var message struct {
				Text  string
				Reset bool
			}
			if json.Unmarshal(frame.Msg, &message) != nil {
				return false, nil
			}
			if message.Text != "" {
				if len(message.Text) > maxSegmentBytes-segment.Len() {
					return false, ErrInput
				}
				segment.WriteString(message.Text)
				if err := emit(aispeech.StreamEvent{Type: aispeech.TranscriptDelta, Text: message.Text}); err != nil {
					return false, err
				}
			}
			if message.Reset {
				if err := settle(); err != nil {
					return false, err
				}
				return false, emit(aispeech.StreamEvent{Type: aispeech.TranscriptTurnEnd})
			}
			return false, nil
		},
		OnClose: func(status websocket.StatusCode, committed bool) error {
			if status == websocket.StatusNormalClosure && committed {
				return settle()
			}
			if status > 0 && status != websocket.StatusNormalClosure {
				return &Error{Status: int(status)}
			}
			return ErrIncomplete
		},
	})
	var network *speechrealtime.Error
	if errors.As(err, &network) {
		return &Error{Status: network.Status}
	}
	return err
}
