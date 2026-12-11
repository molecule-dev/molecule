package elevenlabs

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"

	"github.com/molecule-dev/molecule/go/core/aispeech"
	"github.com/molecule-dev/molecule/go/core/httpclient"
	"github.com/molecule-dev/molecule/go/internal/vendorwire"
)

func TestElevenLabsRetriesBeforeReturningAudio(t *testing.T) {
	const key = "go-synthetic-elevenlabs"
	for _, scenario := range []struct{ name, path, verb string }{
		{"voice discovery", "/v1/voices", http.MethodGet},
		{"buffered audio", "/v1/text-to-speech/go-voice", http.MethodPost},
		{"streaming audio", "/v1/text-to-speech/go-voice/stream", http.MethodPost},
	} {
		t.Run(scenario.name, func(t *testing.T) {
			var mu sync.Mutex
			var calls int
			var payload []byte
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				mu.Lock()
				defer mu.Unlock()
				body, bodyErr := io.ReadAll(r.Body)
				if bodyErr != nil || r.URL.Path != scenario.path || r.Method != scenario.verb || r.Header.Get("Xi-Api-Key") != key {
					t.Error("provider changed request method, route or credential")
				}
				if calls == 0 {
					payload = body
				} else if !bytes.Equal(body, payload) {
					t.Error("provider changed the request body during retry")
				}
				if scenario.verb == http.MethodPost {
					var input map[string]json.RawMessage
					if r.URL.Query().Get("output_format") != "pcm_22050" ||
						json.Unmarshal(body, &input) != nil || string(input["text"]) != `"go-spoken"` {
						t.Error("provider lost the requested audio output or input text")
					}
				}
				calls++
				switch calls {
				case 1:
					w.Header().Set("Retry-After", "0")
					w.WriteHeader(http.StatusTooManyRequests)
				case 2:
					w.Header().Set("Retry-After", "0")
					w.WriteHeader(http.StatusServiceUnavailable)
				default:
					if scenario.verb == http.MethodGet {
						_, _ = io.WriteString(w, `{"voices":[{"voice_id":"go-voice","name":"Go Voice"}]}`)
					} else {
						_, _ = io.WriteString(w, "go-audio")
					}
				}
			}))
			t.Cleanup(server.Close)
			provider, err := New(Config{APIKey: key, BaseURL: server.URL, VoiceID: "go-voice", Format: "pcm_22050"})
			if err != nil {
				t.Fatal("could not start the isolated ElevenLabs provider")
			}
			speech := aispeech.Speech{Text: "go-spoken"}
			switch scenario.name {
			case "voice discovery":
				if voices, err := provider.ListVoices(t.Context()); err != nil || len(voices) != 1 || voices[0].ID != "go-voice" {
					t.Fatalf("retried voice discovery did not return the catalog: %v", err)
				}
			case "buffered audio":
				if result, err := provider.SynthesizeSpeech(t.Context(), speech); err != nil || result.ContentType != "audio/pcm" || string(result.Audio) != "go-audio" {
					t.Fatalf("retried buffered audio did not preserve bytes and MIME type: %v", err)
				}
			case "streaming audio":
				stream, err := provider.SynthesizeStream(t.Context(), speech)
				if err != nil {
					t.Fatalf("retried audio stream failed: %v", err)
				}
				content, readErr := io.ReadAll(stream)
				if closeErr := stream.Close(); readErr != nil || closeErr != nil || string(content) != "go-audio" {
					t.Fatal("audio stream lost data or failed to close")
				}
			}
			mu.Lock()
			defer mu.Unlock()
			if calls != 3 {
				t.Fatalf("sent %d requests, want 3", calls)
			}
		})
	}
}

func TestElevenLabsDiscardsTerminalErrorsAndDoesNotReplayStreams(t *testing.T) {
	const marker = "go-private-elevenlabs-response"
	for _, scenario := range []struct {
		path     string
		status   int
		attempts int
	}{
		{"go-auth", http.StatusUnauthorized, 1},
		{"go-retry", http.StatusServiceUnavailable, 4},
		{"go-read-error", http.StatusOK, 1},
	} {
		t.Run(scenario.path, func(t *testing.T) {
			var mu sync.Mutex
			var calls int
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
				mu.Lock()
				calls++
				mu.Unlock()
				w.Header().Set("Retry-After", "0")
				if scenario.status == http.StatusOK {
					w.Header().Set("Content-Length", "1024")
				}
				w.WriteHeader(scenario.status)
				_, _ = io.WriteString(w, marker)
			}))
			t.Cleanup(server.Close)
			provider, err := New(Config{APIKey: "go-sonic-fixture", BaseURL: server.URL, VoiceID: scenario.path})
			if err != nil {
				t.Fatal("could not initialize the ElevenLabs error fixture")
			}
			stream, err := provider.SynthesizeStream(t.Context(), aispeech.Speech{Text: "go-audio"})
			if scenario.status == http.StatusOK {
				if err != nil {
					t.Fatal("the stream did not open")
				}
				_, err = io.ReadAll(stream)
				_ = stream.Close()
				var readError *httpclient.Error
				if !errors.As(err, &readError) || readError.Code != "TRANSPORT" {
					t.Fatalf("stream did not report a safe transport read error: %v", err)
				}
			} else {
				var failure *vendorwire.Failure
				if stream != nil || !errors.As(err, &failure) || failure.Status != scenario.status || strings.Contains(err.Error(), marker) {
					t.Fatal("terminal streaming response lost its status or exposed its body")
				}
			}
			mu.Lock()
			defer mu.Unlock()
			if calls != scenario.attempts {
				t.Fatalf("sent %d requests, want %d", calls, scenario.attempts)
			}
		})
	}
}

func TestElevenLabsSpeechConfigurationIsSafeToReport(t *testing.T) {
	const marker = "go-synthetic-elevenlabs-configuration"
	config := Config{APIKey: marker, BaseURL: "https://example.invalid/" + marker}
	data, err := json.Marshal(config)
	if err != nil || bytes.Contains(data, []byte(marker)) || strings.Contains(fmt.Sprintf("%v %+v %#v", config, config, config), marker) {
		t.Fatal("reporting the ElevenLabs configuration exposed its credential or endpoint")
	}
	definitions := SecretDefinitions()
	if len(definitions) != 1 || definitions[0].Key != "ELEVENLABS_API_KEY" || definitions[0].Required == nil || !*definitions[0].Required {
		t.Fatal("configuration omitted its required deployment credential")
	}
}
