package molecule

import (
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/molecule-dev/molecule/go/core/aispeech"
)

func TestHostedSpeechOperationsAndTimestamps(t *testing.T) {
	const fixture = "go-speech-fixture"
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var input map[string]any
		if r.Method != http.MethodPost || json.NewDecoder(r.Body).Decode(&input) != nil ||
			r.Header.Get("Content-Type") != "application/json" || r.Header.Get("Authorization") != "Bearer "+fixture {
			t.Error("hosted speech request omitted scoped JSON authorization")
		}
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/v1/services/speech/synthesize":
			if input["input"] != "go-speech" || input["voice"] != "alloy" || input["model"] != "tts-1" ||
				input["responseFormat"] != "wav" || input["speed"] != 1.25 || input["instructions"] != nil {
				t.Error("unexpected synthesized speech options")
			}
			_, _ = w.Write([]byte(`{"audio":"UklGRg==","contentType":"audio/wav"}`))
		case "/v1/services/speech/transcribe":
			if input["audio"] != "UklGRg==" || input["filename"] != "go-clip.wav" || input["model"] != "whisper-1" ||
				input["language"] != "en" || input["prompt"] != "go-hint" || input["timestampGranularity"] != nil ||
				input["responseFormat"] != nil || input["temperature"] != nil {
				t.Error("transcription options did not match hosted service")
			}
			_, _ = w.Write([]byte(`{"text":"go-transcribed","language":"en","duration":1.25,"segments":[{"id":0,"start":0,"end":1.25,"text":"go-transcribed"}]}`))
		default:
			t.Error("unexpected hosted speech method or path")
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer server.Close()
	provider, err := New(Config{ServicesURL: server.URL + "/v1/services/", APIKey: fixture})
	if err != nil {
		t.Fatal(err)
	}
	speed := 1.25
	synthesized, err := provider.Synthesize(t.Context(), aispeech.Synthesis{
		Input: "go-speech", ResponseFormat: "wav", Speed: &speed, Instructions: "go-unsupported",
	})
	if err != nil || synthesized.ContentType != "audio/wav" || string(synthesized.Audio) != "RIFF" {
		t.Fatalf("invalid synthesized speech result: %v", err)
	}
	result, err := provider.Transcribe(t.Context(), aispeech.Transcription{
		AudioInput: aispeech.AudioInput{Audio: synthesized.Audio, Filename: "go-clip.wav", Model: "whisper-1",
			Prompt: "go-hint", Temperature: &speed, ResponseFormat: "srt"},
		Language: "en", TimestampGranularity: "word",
	})
	if err != nil || result.Text != "go-transcribed" || result.Language != "en" || result.Duration == nil ||
		*result.Duration != 1.25 || len(result.Segments) != 1 || result.Segments[0].End != 1.25 {
		t.Fatalf("invalid transcription response: %+v %v", result, err)
	}
}

func TestHostedSpeechLimitsAndSafeRefusals(t *testing.T) {
	t.Setenv("MOLECULE_API_KEY", "")
	const fixture = "go-speech-fixture"
	var calls atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		calls.Add(1)
		w.WriteHeader(http.StatusPaymentRequired)
		_, _ = w.Write([]byte(`{"errorKey":"broker.error.budgetExceeded","error":"go-private-fixture"}`))
	}))
	defer server.Close()
	offline, err := New(Config{ServicesURL: server.URL})
	if err != nil {
		t.Fatal(err)
	}
	_, err = offline.Synthesize(t.Context(), aispeech.Synthesis{Input: "go-speech"})
	var status *ServiceError
	if !errors.As(err, &status) || status.Status != http.StatusUnauthorized || calls.Load() != 0 {
		t.Fatalf("missing project authorization was not handled locally: %v", err)
	}
	provider, err := New(Config{ServicesURL: server.URL, APIKey: fixture})
	if err != nil {
		t.Fatal(err)
	}
	_, err = provider.Synthesize(t.Context(), aispeech.Synthesis{Input: strings.Repeat("🌍", 2049)})
	if !errors.As(err, &status) || status.Status != http.StatusRequestEntityTooLarge || calls.Load() != 0 {
		t.Fatalf("oversized synthesis was sent: %v", err)
	}
	_, err = provider.Transcribe(t.Context(), aispeech.Transcription{
		AudioInput: aispeech.AudioInput{Audio: make([]byte, MaxTranscribeBytes+1)},
	})
	if !errors.As(err, &status) || status.Status != http.StatusRequestEntityTooLarge || calls.Load() != 0 {
		t.Fatalf("oversized audio was sent: %v", err)
	}
	_, err = provider.Synthesize(t.Context(), aispeech.Synthesis{Input: "go-valid-text"})
	if !errors.As(err, &status) || status.Status != http.StatusPaymentRequired ||
		status.ErrorKey != "broker.error.budgetExceeded" || strings.Contains(err.Error(), "go-private-fixture") || calls.Load() != 1 {
		t.Fatalf("unsafe budget failure: %v", err)
	}
}
