package openai

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/core/aispeech"
	"github.com/molecule-dev/molecule/go/internal/vendorwire"
)

func TestOpenAISpeechRetriesConfirmedStatuses(t *testing.T) {
	const key = "go-synthetic-speech-key"
	for _, scenario := range []struct {
		name     string
		statuses []int
		want     int
	}{
		{"retry the documented transient statuses", []int{429, 503, 529, 200}, 4},
		{"stop after three retries", []int{503, 503, 503, 503}, 4},
		{"return an ordinary server error immediately", []int{500}, 1},
		{"return an authentication error immediately", []int{401}, 1},
	} {
		t.Run(scenario.name, func(t *testing.T) {
			var mu sync.Mutex
			var original []byte
			var calls int
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				mu.Lock()
				defer mu.Unlock()
				index := calls
				calls++
				body, err := io.ReadAll(r.Body)
				if err != nil || r.Method != http.MethodPost || r.URL.Path != "/v1/audio/transcriptions" ||
					!strings.HasPrefix(r.Header.Get("Content-Type"), "multipart/form-data;") ||
					r.Header.Get("Authorization") != "Bearer "+key || !bytes.Contains(body, []byte("go-synthetic-wav")) {
					t.Error("the retry did not preserve the original audio request")
				}
				if index == 0 {
					original = body
				} else if !bytes.Equal(original, body) {
					t.Error("multipart body changed across attempts")
				}
				if index >= len(scenario.statuses) {
					t.Error("the provider exceeded the configured attempt budget")
					return
				}
				w.Header().Set("Retry-After", "0")
				w.WriteHeader(scenario.statuses[index])
				if scenario.statuses[index] == http.StatusOK {
					_, _ = w.Write([]byte(`{"text":"go-transcribed"}`))
				} else {
					_, _ = w.Write([]byte(key))
				}
			}))
			t.Cleanup(server.Close)
			provider, err := New(Config{APIKey: key, BaseURL: server.URL})
			if err != nil {
				t.Fatal("could not initialize isolated speech provider")
			}
			transcript, err := provider.Transcribe(t.Context(), aispeech.Transcription{
				AudioInput: aispeech.AudioInput{Audio: []byte("go-synthetic-wav")},
			})
			finalStatus := scenario.statuses[len(scenario.statuses)-1]
			if finalStatus == http.StatusOK {
				if err != nil || transcript.Text != "go-transcribed" {
					t.Fatalf("transcription failed after successfully retrying: %v", err)
				}
			} else {
				var failure *vendorwire.Failure
				if !errors.As(err, &failure) || failure.Status != finalStatus || strings.Contains(err.Error(), key) {
					t.Fatal("terminal response lost its status or included untrusted content")
				}
			}
			mu.Lock()
			defer mu.Unlock()
			if calls != scenario.want {
				t.Fatalf("sent %d requests, want %d", calls, scenario.want)
			}
		})
	}
}

func TestOpenAISpeechHonorsRetryCancellation(t *testing.T) {
	var calls atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		calls.Add(1)
		w.Header().Set("Retry-After", "60")
		w.WriteHeader(http.StatusTooManyRequests)
	}))
	t.Cleanup(server.Close)
	provider, err := New(Config{APIKey: "go-speech-cancellation", BaseURL: server.URL})
	if err != nil {
		t.Fatal("could not initialize cancellation fixture")
	}
	ctx, cancel := context.WithTimeout(t.Context(), 250*time.Millisecond)
	defer cancel()
	_, err = provider.Synthesize(ctx, aispeech.Synthesis{Input: "go-speech"})
	if !errors.Is(err, context.DeadlineExceeded) || calls.Load() != 1 {
		t.Fatalf("retry wait ignored the caller's context: %v, calls = %d", err, calls.Load())
	}
}

func TestOpenAISpeechConfigurationIsSafeToReport(t *testing.T) {
	const key = "go-synthetic-key"
	config := Config{APIKey: key, BaseURL: "https://example.invalid/" + key, Voice: "alloy"}
	encoded, err := json.Marshal(config)
	if err != nil || bytes.Contains(encoded, []byte(key)) || strings.Contains(fmt.Sprintf("%v %+v %#v", config, config, config), key) {
		t.Fatal("reporting the speech configuration exposed its credential or endpoint")
	}
	definitions := SecretDefinitions()
	if len(definitions) != 1 || definitions[0].Key != "OPENAI_API_KEY" || definitions[0].Required == nil || !*definitions[0].Required {
		t.Fatal("speech configuration did not advertise its required credential")
	}
}
