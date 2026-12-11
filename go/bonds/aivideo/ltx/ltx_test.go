package ltx

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/molecule-dev/molecule/go/core/aivideo"
	"github.com/molecule-dev/molecule/go/core/secrets"
)

func requireFailure(t *testing.T, err error, status int, cause error) *Failure {
	t.Helper()
	var failure *Failure
	if !errors.Is(err, cause) || !errors.As(err, &failure) || failure.Status != status {
		t.Fatalf("expected a typed LTX failure with status %d: %v", status, err)
	}
	return failure
}

func TestLTXVideoSubmitAndPoll(t *testing.T) {
	const fixture = "go-ltx-fixture"
	var requests atomic.Int64
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		requests.Add(1)
		if r.Header.Get("Authorization") != "Bearer "+fixture {
			t.Error("missing LTX auth")
		}
		switch {
		case r.Method == http.MethodPost && r.URL.Path == "/v2/text-to-video":
			var body map[string]any
			if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
				t.Errorf("decode LTX body: %v", err)
			}
			duration, exists := body["duration"]
			if !exists || duration != nil || body["prompt"] != "Draw a spring skyline" ||
				body["model"] != DefaultModel || body["resolution"] != DefaultResolution || body["negative_prompt"] != nil {
				t.Errorf("unexpected LTX request body: %+v", body)
			}
			w.WriteHeader(http.StatusAccepted)
			_, _ = io.WriteString(w, `{"id":"go-project/part%2fcut","created_at":"2025-01-02T03:04:05Z"}`)
		case r.Method == http.MethodGet && r.URL.EscapedPath() == "/v2/text-to-video/go-project/part%252fcut":
			_, _ = io.WriteString(w, `{"status":"completed","completed_at":"2025-01-02T03:04:15Z","result":{"video_url":"https://assets.example.test/go-clip.mp4"}}`)
		default:
			t.Errorf("unexpected LTX route: %v %v", r.Method, r.URL.Path)
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer server.Close()
	provider := Default()
	t.Setenv(apiKeyEnv, fixture)
	t.Setenv("LTX_BASE_URL", server.URL+"/")
	t.Setenv("LTX_MODEL", DefaultModel)
	job, err := provider.Generate(t.Context(), aivideo.GenerateParams{Prompt: "Draw a spring skyline", NegativePrompt: "unused"})
	if err != nil || job.ID != "ltx/text-to-video/ltx-2-5-fast/go-project/part%2fcut" || job.CreatedAt == "" {
		t.Fatalf("normalized LTX job: %+v %v", job, err)
	}
	state, err := provider.GetStatus(t.Context(), job.ID)
	if err != nil || state.ID != job.ID || state.Status != aivideo.Completed || state.Model != DefaultModel ||
		state.CompletedAt == "" || state.Result == nil || state.Result.MIMEType != "video/mp4" {
		t.Fatalf("normalized LTX result: %+v %v", state, err)
	}
	for _, id := range []string{"go-invalid", "ltx/text-to-video/go-model/go-task", "ltx/text-to-video/ltx-2-5-fast/a/%2e%2E/b",
		"ltx/text-to-video/ltx-2-5-fast/a//b", "ltx/text-to-video/ltx-2-5-fast/a?b", "ltx/text-to-video/ltx-2-5-fast/a#b"} {
		_, err := provider.GetStatus(t.Context(), id)
		requireFailure(t, err, 400, aivideo.ErrInput)
	}
	if requests.Load() != 2 {
		t.Fatalf("invalid handles made authenticated requests: %d", requests.Load())
	}
}

func TestLTXConfigRedactsPrivateSettings(t *testing.T) {
	config := Config{APIKey: "go-synthetic-key", BaseURL: "https://go-private.example.test", DefaultModel: DefaultModel}
	encoded, err := json.Marshal(config)
	if err != nil {
		t.Fatal(err)
	}
	for _, rendered := range []string{string(encoded), fmt.Sprintf("%+v %#v", config, config), fmt.Sprintf("%+v %#v", New(config), New(config))} {
		if strings.Contains(rendered, config.APIKey) || strings.Contains(rendered, config.BaseURL) {
			t.Fatal("provider configuration exposed private settings")
		}
	}
	defs := SecretDefinitions()
	if len(defs) != 3 || defs[0].Key != apiKeyEnv || defs[0].Required == nil || !*defs[0].Required ||
		defs[1].Key != "LTX_MODEL" || defs[1].Required == nil || *defs[1].Required || defs[1].Example != DefaultModel ||
		defs[2].Key != "LTX_BASE_URL" || defs[2].Example != DefaultBaseURL {
		t.Fatal("LTX secret definitions did not identify the required configuration")
	}
	list := Models()
	list[0] = "go-mutated"
	if len(Models()) != 4 || len(CameraMotions()) != 8 || Models()[0] == "go-mutated" {
		t.Fatal("public model specifications are incomplete or have shared mutable state")
	}
}

func TestLTXImageStorageUploadWithScopedHeaders(t *testing.T) {
	const fixture = "go-ltx-upload-fixture"
	const rawQuery = "z=go-first&a=go%20second"
	jpeg := []byte{0xff, 0xd8, 0xff, 0xe0, 1, 2, 3}
	var requests atomic.Int64
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		requests.Add(1)
		switch r.URL.Path {
		case "/v1/upload":
			body, _ := io.ReadAll(r.Body)
			if r.Method != http.MethodPost || r.Header.Get("Authorization") != "Bearer "+fixture || len(body) != 0 {
				t.Error("LTX upload ticket request must carry API auth and no body")
			}
			_ = json.NewEncoder(w).Encode(map[string]any{
				"upload_url": "http://" + r.Host + "/go-signed?" + rawQuery, "storage_uri": "ltx://go-stored-frame",
				"required_headers": map[string]string{"x-fixture-signed": "go-preserved"},
			})
		case "/go-signed":
			body, _ := io.ReadAll(r.Body)
			if r.Method != http.MethodPut || r.Header.Get("Authorization") != "" || r.URL.RawQuery != rawQuery ||
				r.Header.Get("Content-Type") != "image/jpeg" || r.Header.Get("x-fixture-signed") != "go-preserved" || !bytes.Equal(body, jpeg) {
				t.Error("signed upload changed bytes, query, headers, or scope")
			}
			w.WriteHeader(http.StatusNoContent)
		case "/v2/image-to-video":
			var input map[string]any
			_ = json.NewDecoder(r.Body).Decode(&input)
			if r.Header.Get("Authorization") != "Bearer "+fixture || input["image_uri"] != "ltx://go-stored-frame" ||
				input["duration"] != float64(5) || input["fps"] != float64(24) || input["generate_audio"] != false ||
				input["camera_motion"] != "dolly_in" || input["resolution"] != "720x1280" {
				t.Errorf("unexpected LTX image generation request: %+v", input)
			}
			_, _ = io.WriteString(w, `{"id":"go-image-job"}`)
		default:
			t.Errorf("unexpected request: %s", r.URL.Path)
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer server.Close()
	audio := false
	duration, fps := 4.6, 23.5
	p := New(Config{APIKey: fixture, BaseURL: server.URL})
	_, err := p.Generate(t.Context(), aivideo.GenerateParams{
		Prompt: "Move through the frame", Image: &aivideo.Media{Data: jpeg}, Model: "ltx-2-3-pro", DurationSeconds: &duration,
		Width: 720, Height: 1280, FPS: &fps, GenerateAudio: &audio, CameraMotion: aivideo.DollyIn,
	})
	if err != nil || requests.Load() != 3 {
		t.Fatalf("LTX upload and job submission: requests=%v err=%v", requests.Load(), err)
	}
	if strings.Contains(fmt.Sprintf("%#v", p), fixture) {
		t.Fatal("provider diagnostics exposed its credential")
	}
}

func TestLTXTypedFailuresAndConfiguration(t *testing.T) {
	const fixture = "go-ltx-failure-fixture"
	var response atomic.Value
	type answer struct {
		status int
		body   string
	}
	response.Store(answer{402, `{"error":{"type":"insufficient_funds_error","message":"` + fixture + `"}}`})
	var requests atomic.Int64
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		requests.Add(1)
		got := response.Load().(answer)
		w.WriteHeader(got.status)
		_, _ = io.WriteString(w, got.body)
	}))
	defer server.Close()
	t.Setenv(apiKeyEnv, "")
	p := New(Config{BaseURL: server.URL})
	input := aivideo.GenerateParams{Prompt: "Test failure mapping"}
	if _, err := p.Generate(t.Context(), input); err == nil {
		t.Fatal("missing credential accepted")
	}
	t.Setenv(apiKeyEnv, fixture)
	_, err := p.Generate(t.Context(), input)
	if failure := requireFailure(t, err, 402, aivideo.ErrUpstream); failure.Code != "insufficient_funds_error" ||
		strings.Contains(failure.Error(), fixture) {
		t.Fatalf("unexpected LTX error classification: %v", failure)
	}
	for _, a := range []answer{{200, "not JSON"}, {202, `{"id":"a/%2e%2e/b"}`}, {200, `{"status":"completed"}`}} {
		response.Store(a)
		if a.body == `{"status":"completed"}` {
			_, err = p.GetStatus(t.Context(), "ltx/text-to-video/ltx-2-5-fast/go-task")
		} else {
			_, err = p.Generate(t.Context(), input)
		}
		requireFailure(t, err, 502, aivideo.ErrResponse)
	}
	nan := math.NaN()
	for _, invalid := range []aivideo.GenerateParams{
		{Prompt: input.Prompt, Model: "ltx-2-3-fast"},
		{Prompt: input.Prompt, DurationSeconds: &nan},
		{Prompt: input.Prompt, FPS: &nan},
		{Prompt: input.Prompt, Resolution: "1080p"},
		{Prompt: input.Prompt, CameraMotion: "unexpected"},
	} {
		_, err := p.Generate(t.Context(), invalid)
		requireFailure(t, err, 400, aivideo.ErrInput)
	}
	if requests.Load() != 4 {
		t.Fatalf("bad configuration was transmitted or a paid request was retried: %v", requests.Load())
	}
	registry := secrets.New(nil)
	if err := RegisterSecrets(registry); err != nil || len(registry.Definitions(nil)) != 3 {
		t.Fatal("LTX secret registration is incomplete")
	}
}
