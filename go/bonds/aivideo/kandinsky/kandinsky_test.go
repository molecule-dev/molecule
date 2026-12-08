package kandinsky

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"

	"github.com/molecule-dev/molecule/go/core/aivideo"
	"github.com/molecule-dev/molecule/go/core/secrets"
)

func requireFailure(t *testing.T, err error, status int, cause error) *Failure {
	t.Helper()
	var failure *Failure
	if !errors.Is(err, cause) || !errors.As(err, &failure) || failure.Status != status {
		t.Fatalf("expected a typed Kandinsky failure with status %d: %v", status, err)
	}
	return failure
}

func TestKandinskyMultipartAndUnauthenticatedOutput(t *testing.T) {
	t.Setenv(keyEnv, "")
	var requests atomic.Int64
	image := []byte{0xff, 0xd8, 0xff, 0xe0, 1, 2, 3}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		requests.Add(1)
		if r.Header.Get("Authorization") != "" {
			t.Error("an unconfigured server received an API key")
		}
		if r.Method == http.MethodPost && r.URL.Path == "/v1/videos" {
			if err := r.ParseMultipartForm(32 << 10); err != nil {
				t.Errorf("parse Kandinsky form: %v", err)
				w.WriteHeader(http.StatusBadRequest)
				return
			}
			for field, value := range map[string]string{
				"model": DefaultModel, "prompt": "Draw a passing train", "size": "864x480", "negative_prompt": "blur",
				"fps": "24", "num_frames": "121", "guidance_scale": "1", "num_inference_steps": "10",
				"seed": "7", "sample_audio": "false", "camera_motion": "",
			} {
				if got := r.FormValue(field); got != value {
					t.Errorf("Kandinsky form field %s: got %q want %q", field, got, value)
				}
			}
			file, header, err := r.FormFile("input_reference")
			if err != nil {
				t.Errorf("Kandinsky input reference: %v", err)
				w.WriteHeader(http.StatusBadRequest)
				return
			}
			defer file.Close()
			got, _ := io.ReadAll(file)
			if header.Filename != "first-frame.jpg" || header.Header.Get("Content-Type") != "image/jpeg" || !bytes.Equal(image, got) {
				t.Error("multipart first frame does not preserve type and bytes")
			}
			_, _ = io.WriteString(w, `{"id":"go-tasks/train","created_at":1735787045}`)
			return
		}
		if r.Method == http.MethodGet && r.URL.EscapedPath() == "/v1/videos/go-tasks%2Ftrain" {
			_, _ = io.WriteString(w, `{"status":"completed","completed_at":"2025-01-02T03:04:15Z","expires_at":1735787075,"created_at":1e300,"duration_s":5}`)
			return
		}
		t.Errorf("unexpected Kandinsky route: %s %s", r.Method, r.URL.Path)
		w.WriteHeader(http.StatusNotFound)
	}))
	defer server.Close()
	t.Setenv(baseEnv, server.URL+"/v1/")
	p := New(Config{})
	duration, fps, audio, seed := 5.0, 24.0, false, int64(7)
	params := aivideo.GenerateParams{
		Prompt: "Draw a passing train", NegativePrompt: "blur", Width: 867, Height: 481, FPS: &fps, DurationSeconds: &duration,
		Seed: &seed, GenerateAudio: &audio, CameraMotion: aivideo.DollyIn,
		Image: &aivideo.Media{Base64: "data:image/jpeg;base64," + base64.StdEncoding.EncodeToString(image)},
	}
	job, err := p.Generate(t.Context(), params)
	if err != nil || job.Model != DefaultModel || job.ID != "go-tasks/train" || job.CreatedAt != "2025-01-02T03:04:05.000Z" {
		t.Fatalf("normalized Kandinsky job: %+v %v", job, err)
	}
	state, err := p.GetStatus(t.Context(), job.ID)
	if err != nil || state.Status != aivideo.Completed || state.CreatedAt != "" || state.Result == nil ||
		state.Result.MIMEType != "video/mp4" || state.Result.URL != server.URL+"/v1/videos/go-tasks%2Ftrain/content" ||
		state.Result.ExpiresAt != "2025-01-02T03:04:35.000Z" || len(state.Result.Data) != 0 ||
		state.Result.DurationSeconds == nil || *state.Result.DurationSeconds != 5 || requests.Load() != 2 {
		t.Fatalf("normalized unauthenticated output: %+v %v", state, err)
	}
}

func TestKandinskyProtectedDownloadCacheAndCredentialScope(t *testing.T) {
	const first = "go-kandinsky-download-one"
	const second = "go-kandinsky-download-two"
	var transfers atomic.Int64
	var calls atomic.Int64
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		switch r.URL.Path {
		case "/v1/videos/go-clip":
			_, _ = io.WriteString(w, `{"status":"completed","media_type":"video/mp4"}`)
		case "/v1/videos/go-clip/content":
			switch r.Header.Get("Authorization") {
			case "Bearer " + first:
				if transfers.Add(1) == 1 {
					w.WriteHeader(http.StatusServiceUnavailable)
					_, _ = io.WriteString(w, `{"error":{"code":99}}`)
					return
				}
				_, _ = io.WriteString(w, "go-clip-one")
			case "Bearer " + second:
				transfers.Add(1)
				_, _ = io.WriteString(w, "go-clip-two")
			default:
				t.Error("protected video content was fetched without its scoped credential")
				w.WriteHeader(http.StatusUnauthorized)
			}
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer server.Close()
	t.Setenv(keyEnv, first)
	p := New(Config{BaseURL: server.URL})
	_, err := p.GetStatus(t.Context(), "go-clip")
	if failure := requireFailure(t, err, 503, aivideo.ErrUpstream); failure.Code != "99" {
		t.Fatal("protected transfer discarded the numeric vendor error code")
	}
	var readers sync.WaitGroup
	for range 8 {
		readers.Go(func() {
			status, err := p.GetStatus(t.Context(), "go-clip")
			if err != nil || status.Result == nil || string(status.Result.Data) != "go-clip-one" || status.Result.URL != "" {
				t.Errorf("protected result was not downloaded inline: %v", err)
				return
			}
			status.Result.Data[0] = 'X'
		})
	}
	readers.Wait()
	if transfers.Load() != 2 || calls.Load() < 9 {
		t.Fatalf("protected downloads were repeated or the failed download was cached: transfers=%d calls=%d", transfers.Load(), calls.Load())
	}
	t.Setenv(keyEnv, second)
	status, err := p.GetStatus(t.Context(), "go-clip")
	if err != nil || status.Result == nil || string(status.Result.Data) != "go-clip-two" || transfers.Load() != 3 ||
		strings.Contains(fmt.Sprintf("%#v", p), second) {
		t.Fatalf("new credential reused wrong protected result or exposed a key: %v", err)
	}
}

func TestKandinskyInputGuardsAndStateMapping(t *testing.T) {
	var calls atomic.Int64
	var state atomic.Value
	state.Store(`{"status":"queued"}`)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		_, _ = io.WriteString(w, state.Load().(string))
	}))
	defer server.Close()
	p := New(Config{BaseURL: server.URL})
	nan, nonDistilled, overflow := math.NaN(), 5.0, 1e308
	for _, params := range []aivideo.GenerateParams{
		{Prompt: "Test guard", GuidanceScale: &nonDistilled}, {Prompt: "Test guard", FPS: &nan},
		{Prompt: "Test guard", DurationSeconds: &overflow}, {Prompt: "Test guard", Resolution: "HD"},
		{Prompt: "Test guard", Image: &aivideo.Media{URL: "https://example.test/frame.jpg"}},
	} {
		_, err := p.Generate(t.Context(), params)
		requireFailure(t, err, 400, aivideo.ErrInput)
	}
	for _, id := range []string{"", "go-clip//part", "clip/%2e%2E/next", "go-path?ref", "go-path#part"} {
		_, err := p.GetStatus(t.Context(), id)
		requireFailure(t, err, 400, aivideo.ErrInput)
	}
	if calls.Load() != 0 {
		t.Fatalf("Kandinsky input validation sent %d requests", calls.Load())
	}
	for raw, expected := range map[string]aivideo.State{
		`{"status":"queued"}`:      aivideo.Pending,
		`{"status":"in_progress"}`: aivideo.Processing,
		`{"status":"failed","error":{"code":"bad_prompt","message":"prompt refused"}}`: aivideo.Failed,
	} {
		state.Store(raw)
		status, err := p.GetStatus(t.Context(), "go-clip")
		if err != nil || status.Status != expected || expected == aivideo.Failed &&
			(status.Error == nil || status.Error.Type != "bad_prompt" || status.Error.Message != "prompt refused") {
			t.Fatalf("Kandinsky state %s: %+v %v", expected, status, err)
		}
	}
	state.Store(`{"status":"unexpected"}`)
	_, err := p.GetStatus(t.Context(), "go-clip")
	requireFailure(t, err, 502, aivideo.ErrResponse)
	registry := secrets.New(nil)
	if err := RegisterSecrets(registry); err != nil || len(registry.Definitions(nil)) != 3 {
		t.Fatal("Kandinsky secret registration is incomplete")
	}
}

func TestKandinskyDefaultAndSecretDefinitions(t *testing.T) {
	t.Setenv(baseEnv, "")
	t.Setenv(keyEnv, "")
	provider := Default()
	_, err := provider.GetStatus(t.Context(), "go-job")
	var missing *secrets.ConfigError
	if !errors.As(err, &missing) || missing.ErrorKey() != "config.notConfigured" {
		t.Fatal("the default provider did not report the missing server URL")
	}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/v1/videos/go-job" || r.Header.Get("Authorization") != "" {
			t.Error("the provider changed the late-bound endpoint or sent empty credentials")
		}
		_, _ = io.WriteString(w, `{"status":"queued"}`)
	}))
	defer server.Close()
	t.Setenv(baseEnv, server.URL+"/v1/")
	if state, err := provider.GetStatus(t.Context(), "go-job"); err != nil || state.ID != "go-job" || state.Status != aivideo.Pending {
		t.Fatal("the default provider did not use the environment set after construction")
	}
	config := Config{BaseURL: "https://go-private.example.test", APIKey: "go-synthetic-key", DefaultModel: DefaultModel}
	encoded, err := json.Marshal(config)
	if err != nil {
		t.Fatal(err)
	}
	if fields := string(encoded) + fmt.Sprintf("%+v %#v", config, config); strings.Contains(fields, config.BaseURL) || strings.Contains(fields, config.APIKey) {
		t.Fatal("provider configuration exposed private settings")
	}
	defs := SecretDefinitions()
	if len(defs) != 3 || defs[0].Key != baseEnv || defs[0].Required == nil || !*defs[0].Required || defs[1].Key != keyEnv ||
		defs[1].Required == nil || *defs[1].Required || defs[2].Key != "KANDINSKY_MODEL" || defs[2].Example != DefaultModel {
		t.Fatal("Kandinsky secret definitions did not identify the required settings")
	}
}
