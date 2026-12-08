package nemospeech

import (
	"bytes"
	"context"
	"encoding/binary"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/coder/websocket"
	"github.com/molecule-dev/molecule/go/core/aispeech"
	"github.com/molecule-dev/molecule/go/internal/speechpcm"
)

func TestNeMoMultipartNormalizesWAVAndSpeakers(t *testing.T) {
	const credential = "go-nemo-fixture"
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer "+credential || r.Method != http.MethodPost {
			t.Error("NeMo request did not carry its configured scope and method")
		}
		if err := r.ParseMultipartForm(1 << 20); err != nil {
			t.Errorf("NeMo request not multipart: %v", err)
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		defer r.MultipartForm.RemoveAll()
		clip, part, err := r.FormFile("file")
		if err != nil {
			t.Error("missing NeMo audio file")
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		defer clip.Close()
		raw, err := io.ReadAll(clip)
		rate, samples, failure := speechpcm.DecodeWAV(raw)
		if err != nil || failure != nil || rate != 16000 || !reflect.DeepEqual(samples, []int16{0, 1000, 2000}) ||
			part.Filename != "audio.wav" || part.Header.Get("Content-Type") != "audio/wav" {
			t.Errorf("NeMo input was not translated to 16 kHz mono: %d %v %v", rate, samples, failure)
		}
		switch r.URL.Path {
		case "/v1/audio/transcriptions":
			switch r.FormValue("response_format") {
			case "verbose_json":
				if r.FormValue("diarization") != "true" || r.FormValue("model") != "go-model" || r.FormValue("language") != "en" {
					t.Error("transcription omitted model, language, or diarization")
				}
				_, _ = w.Write([]byte(`{"text":"go one two","words":[{"word":"go","start":0.1,"end":0.2,"speaker":0},{"word":"one","start":0.2,"end":0.4,"speaker":"speaker-00"},{"word":"two","start":0.4,"end":0.6,"speaker":"1"}]}`))
			case "text":
				_, _ = w.Write([]byte("go-plain"))
			default:
				t.Error("unexpected transcript format")
				w.WriteHeader(http.StatusBadRequest)
			}
		case "/v1/audio/diarizations":
			_, _ = w.Write([]byte(`{"segments":[{"start":0.5,"end":1.0,"speaker":"2"},{"start":0,"end":0.5}]}`))
		default:
			t.Error("unexpected NeMo endpoint")
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer server.Close()
	p, err := New(Config{BaseURL: server.URL + "/v1/", APIKey: credential, DefaultModel: "go-model"})
	if err != nil {
		t.Fatal(err)
	}
	audio := speechpcm.WAV([]byte{0, 0, 208, 7}, 8000)
	input := aispeech.Transcription{AudioInput: aispeech.AudioInput{Audio: audio}, Language: "en", Diarize: true}
	result, err := p.Transcribe(t.Context(), input)
	if err != nil || len(result.Segments) != 2 || len(result.Words) != 3 || result.Segments[0].Speaker != "speaker_0" ||
		result.Segments[0].Text != "go one" || result.Segments[1].Speaker != "speaker_1" || result.Text != "go one two" {
		t.Fatalf("NeMo speaker segments: %+v %v", result, err)
	}
	input.ResponseFormat = "text"
	if _, err := p.Transcribe(t.Context(), input); !errors.Is(err, ErrInput) {
		t.Fatalf("entered an unsupported diarization format: %v", err)
	}
	input.Diarize = false
	raw, err := p.Transcribe(t.Context(), input)
	if err != nil || raw.Text != "go-plain" {
		t.Fatalf("text transcription: %+v %v", raw, err)
	}
	diarized, err := p.Diarize(t.Context(), aispeech.Diarization{Audio: audio, MaxSpeakers: 2})
	if err != nil || len(diarized) != 2 || diarized[0].Speaker != "speaker_unknown" || diarized[1].Speaker != "speaker_2" ||
		diarized[0].Start != 0 || diarized[1].Start != 0.5 {
		t.Fatalf("speaker-only endpoint: %+v %v", diarized, err)
	}
}

func TestNeMoStreamingWaitsForSessionAndFinal(t *testing.T) {
	const fixture = "go-nemo-stream"
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/v1/audio/transcriptions/realtime" || r.Header.Get("Authorization") != "Bearer "+fixture {
			t.Error("stream opened outside its authorized endpoint")
			w.WriteHeader(http.StatusForbidden)
			return
		}
		conn, err := websocket.Accept(w, r, nil)
		if err != nil {
			t.Error(err)
			return
		}
		defer conn.CloseNow()
		ctx, cancel := context.WithTimeout(r.Context(), 3*time.Second)
		defer cancel()
		if err := conn.Write(ctx, websocket.MessageText, []byte(`{"type":"session.created"}`)); err != nil {
			t.Error(err)
			return
		}
		kind, message, err := conn.Read(ctx)
		if err != nil || kind != websocket.MessageText || string(message) != `{"diarization":true,"type":"session.update"}` {
			t.Errorf("unexpected session update: %v", err)
			return
		}
		var raw bytes.Buffer
		for {
			kind, message, err := conn.Read(ctx)
			if err != nil {
				t.Error(err)
				return
			}
			if kind == websocket.MessageText {
				if string(message) != `{"type":"input_audio_buffer.commit"}` {
					t.Error("stream did not commit the input buffer")
				}
				break
			}
			raw.Write(message)
		}
		if got := raw.Bytes(); len(got) != 6 || binary.LittleEndian.Uint16(got[2:]) != 1000 {
			t.Error("stream lost its split PCM sample or fractional resampling position")
		}
		for _, frame := range []string{
			`{"type":"conversation.item.input_audio_transcription.delta","delta":"go-partial"}`,
			`{"type":"conversation.item.input_audio_transcription.completed","transcript":"go-finished","words":[{"word":"go","speaker":2}]}`,
		} {
			if err := conn.Write(ctx, websocket.MessageText, []byte(frame)); err != nil {
				t.Error(err)
				return
			}
		}
		_, _, _ = conn.Read(ctx)
	}))
	defer server.Close()
	p, err := New(Config{BaseURL: server.URL, APIKey: fixture, FinalTimeout: 2 * time.Second, SessionUpdate: map[string]any{"diarization": false}})
	if err != nil {
		t.Fatal(err)
	}
	audio := make(chan []byte, 2)
	audio <- []byte{0}
	audio <- []byte{0, 208, 7}
	close(audio)
	var events []aispeech.StreamEvent
	diarize := true
	err = p.Stream(t.Context(), audio, aispeech.StreamOptions{SampleRate: 8000, Diarize: &diarize}, func(out aispeech.StreamEvent) error {
		events = append(events, out)
		return nil
	})
	if err != nil || len(events) != 2 || events[0].Type != aispeech.PartialTranscript || events[0].Text != "go-partial" ||
		events[1].Type != aispeech.FinalTranscript || events[1].Text != "go-finished" || len(events[1].Words) != 1 ||
		events[1].Words[0].Speaker != "speaker_2" || p.AppendOnly() {
		t.Fatalf("NeMo stream events: %+v %v", events, err)
	}
}

func TestNeMoServerErrorRedaction(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusTooManyRequests)
		_, _ = w.Write([]byte(`{"error":{"type":"rate_limit_error","message":"go-private-fixture"}}`))
	}))
	defer server.Close()
	p, err := New(Config{BaseURL: server.URL})
	if err != nil {
		t.Fatal(err)
	}
	input := aispeech.Transcription{AudioInput: aispeech.AudioInput{Audio: speechpcm.WAV([]byte{0, 0}, 16000)}}
	_, err = p.Transcribe(t.Context(), input)
	var remote *Error
	if !errors.As(err, &remote) || remote.Status != 429 || remote.Code != "rate_limit_error" ||
		strings.Contains(err.Error(), "go-private-fixture") {
		t.Fatalf("NeMo upstream failure leaked a vendor payload or lost its status: %v", err)
	}
}
