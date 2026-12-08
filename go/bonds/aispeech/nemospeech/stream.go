package nemospeech

import (
	"context"
	"encoding/json"
	"errors"

	"github.com/coder/websocket"
	"github.com/molecule-dev/molecule/go/core/aispeech"
	"github.com/molecule-dev/molecule/go/internal/speechpcm"
	"github.com/molecule-dev/molecule/go/internal/speechrealtime"
)

const (
	frameBytes    = speechpcm.TargetRate / 10 * 2
	eventDelta    = "conversation.item.input_audio_transcription.delta"
	eventComplete = "conversation.item.input_audio_transcription.completed"
)

type socketEvent struct {
	Type       string
	Delta      string
	Text       string
	Transcript *string
	Words      []rawWord
	Error      json.RawMessage
}

func (e socketEvent) failed() bool {
	return e.Type == "error" || len(e.Error) != 0 && string(e.Error) != "null"
}

func (p *Provider) Stream(ctx context.Context, audio <-chan []byte, input aispeech.StreamOptions, emit func(aispeech.StreamEvent) error) error {
	if emit == nil {
		return ErrInput
	}
	update := p.update
	if input.Diarize != nil {
		options := map[string]any{"type": "session.update"}
		if len(update) != 0 && json.Unmarshal(update, &options) != nil {
			return ErrInput
		}
		options["diarization"] = *input.Diarize
		var err error
		update, err = json.Marshal(options)
		if err != nil {
			return ErrInput
		}
	}
	err := speechrealtime.Run(ctx, audio, input.SampleRate, speechrealtime.Config{
		URL: p.baseURL + "/v1/audio/transcriptions/realtime", Headers: p.headers(), HTTPClient: p.socketClient,
		FinalTimeout: p.finalTimeout, BlockBytes: frameBytes,
		Start: func(ctx context.Context, socket *websocket.Conn) error { return waitReady(ctx, socket, update) },
		SendBlock: func(ctx context.Context, socket *websocket.Conn, data []byte) error {
			return speechrealtime.Write(ctx, socket, websocket.MessageBinary, data)
		},
		Finish: func(ctx context.Context, socket *websocket.Conn) error {
			return speechrealtime.Write(ctx, socket, websocket.MessageText, []byte(`{"type":"input_audio_buffer.commit"}`))
		},
		OnText: func(data []byte, committed bool) (bool, error) {
			var event socketEvent
			if json.Unmarshal(data, &event) != nil {
				return false, nil
			}
			if event.failed() {
				return false, &Error{}
			}
			switch event.Type {
			case eventDelta:
				text := event.Delta
				if text == "" {
					text = event.Text
				}
				if text != "" {
					return false, emit(aispeech.StreamEvent{Type: aispeech.PartialTranscript, Text: text})
				}
			case eventComplete:
				text := event.Text
				if event.Transcript != nil {
					text = *event.Transcript
				}
				return committed, emit(aispeech.StreamEvent{Type: aispeech.FinalTranscript, Text: text, Words: wordsOf(event.Words)})
			}
			return false, nil
		},
	})
	var transportError *speechrealtime.Error
	if errors.As(err, &transportError) {
		return &Error{Status: transportError.Status}
	}
	return err
}

func waitReady(ctx context.Context, socket *websocket.Conn, update []byte) error {
	for {
		kind, data, err := socket.Read(ctx)
		if err != nil {
			return ErrIncomplete
		}
		if kind != websocket.MessageText {
			continue
		}
		var event socketEvent
		if json.Unmarshal(data, &event) != nil {
			continue
		}
		if event.failed() {
			return &Error{}
		}
		if event.Type == "session.created" {
			if len(update) != 0 {
				return speechrealtime.Write(ctx, socket, websocket.MessageText, update)
			}
			return nil
		}
	}
}
