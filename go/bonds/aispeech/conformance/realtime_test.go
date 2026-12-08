package conformance_test

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/coder/websocket"
	"github.com/molecule-dev/molecule/go/bonds/aispeech/audio8"
	"github.com/molecule-dev/molecule/go/bonds/aispeech/confucius4"
	"github.com/molecule-dev/molecule/go/core/aispeech"
	"github.com/molecule-dev/molecule/go/internal/speechpcm"
)

func TestAudio8RealtimeAudioCommitAndLanguage(t *testing.T) {
	t.Setenv("AUDIO8_TARGET_DELAY_MS", "")
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/v1/realtime" {
			t.Error("Audio8 realtime request used the wrong path")
		}
		socket, err := websocket.Accept(w, r, nil)
		if err != nil {
			t.Error(err)
			return
		}
		defer socket.CloseNow()
		ctx, cancel := context.WithTimeout(r.Context(), 3*time.Second)
		defer cancel()
		for index, expected := range []string{"session.update", "input_audio_buffer.commit", "input_audio_buffer.append", "input_audio_buffer.commit"} {
			kind, data, err := socket.Read(ctx)
			var message struct {
				Type, Model, Language string
				Delay                 int `json:"target_delay_ms"`
				Final                 *bool
				Audio                 []byte
			}
			if err != nil || kind != websocket.MessageText || json.Unmarshal(data, &message) != nil || message.Type != expected {
				t.Errorf("Audio8 frame %d did not match its documented protocol: %v", index, err)
				return
			}
			switch index {
			case 0:
				if message.Model != "go-audio-model" || message.Language != "zh" || message.Delay != 480 {
					t.Error("Audio8 setup did not select the requested model or normalized language")
				}
			case 1, 3:
				if message.Final == nil || *message.Final != (index == 3) {
					t.Error("Audio8 lost the final commit flag")
				}
			case 2:
				if !reflect.DeepEqual(message.Audio, []byte{0, 0, 232, 3, 208, 7}) {
					t.Error("Audio8 audio was not normalized to PCM16 at 16 kHz")
				}
			}
		}
		for _, response := range []string{
			`{"type":"transcription.delta","delta":"go-partial"}`, `{"type":"transcription.done","text":"go-final"}`,
		} {
			if err := socket.Write(ctx, websocket.MessageText, []byte(response)); err != nil {
				t.Error(err)
				return
			}
		}
		_, _, _ = socket.Read(ctx)
	}))
	defer server.Close()
	bond, err := audio8.New(audio8.Config{RealtimeURL: server.URL + "/v1/realtime", Model: "go-audio-model", FinalTimeout: time.Second})
	if err != nil {
		t.Fatal(err)
	}
	for _, delay := range []int{240, 320, 480, 560} {
		if !audio8.ValidTargetDelay(delay) {
			t.Fatalf("rejected the supported %d ms clock", delay)
		}
	}
	if audio8.ValidTargetDelay(241) || audio8.ValidTargetDelay(640) || bond.AppendOnly() {
		t.Fatal("invalid Audio8 clock or append-only semantics")
	}
	clip := aispeech.AudioInput{Audio: speechpcm.WAV([]byte{0, 0, 208, 7}, 8000)}
	if _, err := bond.Transcribe(t.Context(), aispeech.Transcription{AudioInput: clip, Language: "et"}); !errors.Is(err, audio8.ErrInput) {
		t.Fatalf("unsupported model language: %v", err)
	}
	out, err := bond.Transcribe(t.Context(), aispeech.Transcription{AudioInput: clip, Language: "zh-CN"})
	if err != nil || out.Text != "go-final" || out.Language != "zh" {
		t.Fatalf("Audio8 final transcript: %+v %v", out, err)
	}
}

func TestConfucius4AppendOnlyAndTurnResets(t *testing.T) {
	const authorized = "go-confucius-fixture"
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/asr_stream_api_v1" {
			t.Error("Confucius4 stream opened at an unexpected route")
		}
		socket, err := websocket.Accept(w, r, nil)
		if err != nil {
			t.Error(err)
			return
		}
		defer socket.CloseNow()
		ctx, cancel := context.WithTimeout(r.Context(), 3*time.Second)
		defer cancel()
		first, raw, err := socket.Read(ctx)
		var setup struct {
			RequestID string `json:"requestId"`
			Channels  int
			Rate      int    `json:"sample_rate"`
			Secret    string `json:"secret_key"`
			UseVAD    bool   `json:"use_vad"`
			Language  string
			Mode      string
			Smooth    *bool
			Prompt    string `json:"system_prompt"`
		}
		if err != nil || first != websocket.MessageText || json.Unmarshal(raw, &setup) != nil || setup.RequestID == "" ||
			setup.Channels != 1 || setup.Rate != 16000 || setup.Secret != authorized || !setup.UseVAD ||
			setup.Language != "zhen" || setup.Mode != "slow" || setup.Smooth == nil || *setup.Smooth || setup.Prompt != "go-context" {
			t.Error("Confucius4 setup did not match the scoped stream configuration")
			return
		}
		kind, audio, err := socket.Read(ctx)
		if err != nil || kind != websocket.MessageBinary || !reflect.DeepEqual(audio, []byte{0, 0, 232, 3, 208, 7}) {
			t.Error("Confucius4 lost or misencoded its PCM audio")
			return
		}
		end, marker, err := socket.Read(ctx)
		if err != nil || end != websocket.MessageText || string(marker) != confucius4.EndOfAudio {
			t.Error("Confucius4 did not send its end-of-audio marker")
			return
		}
		for _, frame := range []string{
			`{"msg":{"text":"go-first"}}`, `{"msg":{"text":" turn","reset":true}}`,
			`{"msg":{"text":"go-second"}}`,
		} {
			if err := socket.Write(ctx, websocket.MessageText, []byte(frame)); err != nil {
				t.Error(err)
				return
			}
		}
		_ = socket.Close(websocket.StatusNormalClosure, "")
	}))
	defer server.Close()
	smooth := false
	p, err := confucius4.New(confucius4.Config{URL: server.URL + "/asr_stream_api_v1", SecretKey: authorized, UseVAD: true, Smooth: &smooth})
	if err != nil {
		t.Fatal(err)
	}
	audio := make(chan []byte, 2)
	audio <- []byte{0}
	audio <- []byte{0, 208, 7}
	close(audio)
	var got []aispeech.StreamEvent
	err = p.Stream(t.Context(), audio, aispeech.StreamOptions{SampleRate: 8000, Prompt: "go-context"}, func(event aispeech.StreamEvent) error {
		got = append(got, event)
		return nil
	})
	want := []aispeech.StreamEvent{
		{Type: aispeech.TranscriptDelta, Text: "go-first"}, {Type: aispeech.TranscriptDelta, Text: " turn"},
		{Type: aispeech.FinalTranscript, Text: "go-first turn"}, {Type: aispeech.TranscriptTurnEnd},
		{Type: aispeech.TranscriptDelta, Text: "go-second"}, {Type: aispeech.FinalTranscript, Text: "go-second"},
	}
	if err != nil || !reflect.DeepEqual(got, want) || !p.AppendOnly() {
		t.Fatalf("Confucius4 stream did not preserve turn boundaries: %+v %v", got, err)
	}
	if err := p.Stream(t.Context(), audio, aispeech.StreamOptions{Prompt: strings.Repeat("🌍", 2001)}, func(aispeech.StreamEvent) error { return nil }); !errors.Is(err, confucius4.ErrInput) {
		t.Fatalf("Confucius4 sent an oversized system prompt: %v", err)
	}
}

func TestSelfHostedSpeechRefusesIncompleteStreams(t *testing.T) {
	for _, test := range []struct {
		name   string
		close  websocket.StatusCode
		frames int
		create func(string) (aispeech.StreamingTranscriber, error)
		check  func(error) bool
	}{
		{"audio8", websocket.StatusNormalClosure, 3, func(raw string) (aispeech.StreamingTranscriber, error) {
			return audio8.New(audio8.Config{RealtimeURL: raw, TargetDelayMS: 480, FinalTimeout: time.Second})
		}, func(err error) bool { return errors.Is(err, audio8.ErrIncomplete) }},
		{"confucius4", confucius4.CloseBadKey, 1, func(raw string) (aispeech.StreamingTranscriber, error) {
			return confucius4.New(confucius4.Config{URL: raw, FinalTimeout: time.Second})
		}, func(err error) bool {
			var failed *confucius4.Error
			return errors.As(err, &failed) && failed.Status == confucius4.CloseBadKey
		}},
	} {
		t.Run(test.name, func(t *testing.T) {
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				socket, err := websocket.Accept(w, r, nil)
				if err != nil {
					t.Error(err)
					return
				}
				defer socket.CloseNow()
				ctx, cancel := context.WithTimeout(r.Context(), 2*time.Second)
				defer cancel()
				for range test.frames {
					if _, _, err := socket.Read(ctx); err != nil {
						t.Error("test server did not receive the expected setup or audio commit")
						return
					}
				}
				_ = socket.Close(test.close, "go-private-fixture")
			}))
			defer server.Close()
			p, err := test.create(server.URL)
			if err != nil {
				t.Fatal(err)
			}
			audio := make(chan []byte)
			if test.name == "audio8" {
				close(audio)
			}
			err = p.Stream(t.Context(), audio, aispeech.StreamOptions{}, func(aispeech.StreamEvent) error { return nil })
			if !test.check(err) || strings.Contains(err.Error(), "go-private-fixture") {
				t.Fatalf("incomplete stream was accepted or its upstream closure disclosed: %v", err)
			}
		})
	}
}
