package minimax

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"image"
	"image/color"
	"image/draw"
	"image/png"
	"io"
	"math"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/core/aivideo"
	"github.com/molecule-dev/molecule/go/core/secrets"
	"github.com/molecule-dev/molecule/go/infrastructure/bond"
)

func TestMiniMaxVideoCredentialRedaction(t *testing.T) {
	const credential = "go-minimax-synthetic-credential"
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case submitPath:
			_, _ = fmt.Fprintf(w, `{"task_id":%q}`, credential)
		case statusPath + "go-job":
			_, _ = fmt.Fprintf(w, `{"task":{"id":"go-job","model":%q,"status":"failed","error":{"code":%q,"message":%q}}}`,
				credential, credential, credential)
		default:
			w.WriteHeader(http.StatusUnauthorized)
			_, _ = fmt.Fprintf(w, `{"error":{"code":%q,"message":%q}}`, credential, credential)
		}
	}))
	t.Cleanup(server.Close)
	config := Config{APIKey: credential, BaseURL: server.URL}
	encoded, err := json.Marshal(config)
	if err != nil || strings.Contains(string(encoded), credential) || strings.Contains(string(encoded), server.URL) ||
		strings.Contains(fmt.Sprintf("%v %+v %#v", config, config, config), credential) {
		t.Fatal("formatting the MiniMax configuration exposed its credentials or endpoint")
	}
	provider := New(config)
	if job, err := provider.Generate(t.Context(), aivideo.GenerateParams{Prompt: "go-video"}); !errors.Is(err, aivideo.ErrResponse) || job.ID != "" {
		t.Fatalf("the provider returned a credential reflected as a task ID: %v", err)
	}
	status, err := provider.GetStatus(t.Context(), "go-job")
	if err != nil || status.Error == nil || status.Error.Type != "" || status.Model != "" || strings.Contains(status.Error.Message, credential) {
		t.Fatal("failed task metadata exposed a reflected credential")
	}
	_, err = provider.GetStatus(t.Context(), "go-refused")
	var failure *Failure
	if !errors.As(err, &failure) || failure.Status != http.StatusUnauthorized || failure.Code != "" || strings.Contains(err.Error(), credential) {
		t.Fatal("rejected task exposed a reflected credential or lost its typed status")
	}
	definitions := SecretDefinitions()
	if len(definitions) != 3 || definitions[0].Key != "MINIMAX_API_KEY" || definitions[0].Required == nil || !*definitions[0].Required {
		t.Fatal("MiniMax video did not advertise its credential requirement")
	}
}

func TestMiniMaxVideoModelAndRequestValidation(t *testing.T) {
	cfg := Config{DefaultModel: DefaultModel}
	params := aivideo.GenerateParams{Prompt: "a circle"}
	body, err := generationRequest(params, cfg)
	if err != nil || body.Model != DefaultModel || body.Duration != 5 || body.Resolution != "768P" || body.Ratio != "16:9" || len(body.Content) != 1 {
		t.Fatal("text-to-video defaults changed")
	}
	params.Resolution = "2560x1440"
	params.Width, params.Height = 640, 480
	body, err = generationRequest(params, cfg)
	if err != nil || body.Resolution != "2K" || body.Ratio != "16:9" {
		t.Fatal("explicit resolution did not override dimensions")
	}
	params.Resolution, params.Model = "768x1024", MaxModel
	params.Image = &aivideo.Media{Data: []byte("\x89PNG\r\n\x1a\n")}
	cfg.PromptExpansionMode = Quality
	body, err = generationRequest(params, cfg)
	if err != nil || body.Resolution != "768P" || body.Ratio != "adaptive" || body.Extra == nil || body.Extra.PromptExpansionMode != Quality ||
		len(body.Content) != 2 || body.Content[1].Role != "first_frame" || !strings.HasPrefix(body.Content[1].Image.URL, "data:image/png;base64,") {
		t.Fatal("image-to-video configuration changed")
	}
	cfg.PromptExpansionMode = ""
	for _, test := range []struct {
		name   string
		change func(*aivideo.GenerateParams)
	}{
		{"unknown model", func(p *aivideo.GenerateParams) { p.Model = "unknown" }},
		{"480P on base", func(p *aivideo.GenerateParams) { p.Model, p.Resolution = DefaultModel, "640x480" }},
		{"2K on Max", func(p *aivideo.GenerateParams) { p.Resolution = "2560x1440" }},
		{"invalid duration", func(p *aivideo.GenerateParams) { value := math.NaN(); p.DurationSeconds = &value }},
		{"adaptive on Lite", func(p *aivideo.GenerateParams) { p.Model = LiteModel }},
		{"invalid dimensions", func(p *aivideo.GenerateParams) { p.Resolution = "0x720" }},
		{"conflicting image inputs", func(p *aivideo.GenerateParams) {
			p.Image = &aivideo.Media{Data: p.Image.Data, URL: "https://example.test/fixture.png"}
		}},
	} {
		t.Run(test.name, func(t *testing.T) {
			invalid := params
			test.change(&invalid)
			if _, err := generationRequest(invalid, cfg); !errors.Is(err, aivideo.ErrInput) {
				t.Fatal("invalid generation reached the provider")
			}
		})
	}
}

func TestMiniMaxVideoSubmitAndStatusLifecycle(t *testing.T) {
	var posts, polls atomic.Int32
	requestBody := make(chan json.RawMessage, 1)
	queryReplies := []json.RawMessage{
		json.RawMessage(`{"task":{"id":"go-t","status":"queued","created_at":1700000000}}`),
		json.RawMessage(`{"task":{"id":"go-t","status":"running","updated_at":1700000001}}`),
		json.RawMessage(`{"task":{"id":"go-t","status":"succeeded","updated_at":1700000002.123,"duration":4,"content":{"url":"https://example.test/go-fixture.mp4"}}}`),
		json.RawMessage(`{"task":{"id":"go-t","status":"cancelled","updated_at":1700000003}}`),
		json.RawMessage(`{"task":{"id":"go-t","status":"failed","error":{"code":101,"message":"private vendor text"}}}`),
		json.RawMessage(`{"task":{"id":"go-t","status":"succeeded","content":{}}}`),
	}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer go-fixture-key" {
			t.Error("missing MiniMax authorization")
		}
		w.Header().Set("Content-Type", "application/json")
		if r.Method == http.MethodPost && r.URL.Path == submitPath {
			first := posts.Add(1) == 1
			var raw json.RawMessage
			var inputs map[string]json.RawMessage
			if json.NewDecoder(r.Body).Decode(&raw) != nil || json.Unmarshal(raw, &inputs) != nil || string(inputs["model"]) != `"MiniMax-H3-Highspeed"` ||
				string(inputs["ratio"]) != `"3:4"` || string(inputs["resolution"]) != `"480P"` || string(inputs["duration"]) != "4" ||
				len(inputs) != 5 || !strings.Contains(string(inputs["content"]), "go-fixture prompt") || r.Header.Get("Content-Type") != "application/json" {
				t.Error("unexpected MiniMax video submit payload")
			}
			if first {
				requestBody <- raw
			}
			fmt.Fprint(w, `{"task_id":"go-test/path%2f+"}`)
			return
		}
		if r.Method != http.MethodGet || r.URL.EscapedPath() != statusPath+"go-test/path%252f%2B" {
			t.Error("task identifier escaped the query path")
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		if index := int(polls.Add(1)) - 1; index < len(queryReplies) {
			_, _ = w.Write(queryReplies[index])
			return
		}
		w.WriteHeader(http.StatusTooManyRequests)
		fmt.Fprint(w, `{"error":{"code":"rate_limited","message":"private vendor text"}}`)
	}))
	defer server.Close()
	provider := New(Config{})
	t.Setenv("MINIMAX_API_KEY", "")
	t.Setenv("MINIMAX_BASE_URL", "")
	var configError *secrets.ConfigError
	if _, err := provider.GetStatus(t.Context(), "go-model"); !errors.As(err, &configError) ||
		configError.StatusCode() != 503 || configError.ErrorKey() != "config.notConfigured" ||
		!strings.Contains(configError.Error(), "https://platform.minimax.io/") {
		t.Fatal("missing credentials did not return a deployment error")
	}
	t.Setenv("MINIMAX_API_KEY", "go-fixture-key")
	t.Setenv("MINIMAX_VIDEO_MODEL", HighspeedModel)
	if _, err := New(Config{BaseURL: server.URL}).GetStatus(t.Context(), "go-model"); !errors.As(err, &configError) || polls.Load() != 0 {
		t.Fatal("an explicit endpoint override received ambient credentials")
	}
	t.Setenv("MINIMAX_BASE_URL", server.URL)
	var registry bond.Registry
	if err := aivideo.SetProvider(&registry, provider); err != nil {
		t.Fatal(err)
	}
	bound, err := aivideo.RequireProvider(&registry)
	if err != nil || bound != provider || !aivideo.HasProvider(&registry) || aivideo.HasProvider(nil) {
		t.Fatal("MiniMax video bond was not resolved")
	}
	duration := 4.1
	job, err := bound.Generate(t.Context(), aivideo.GenerateParams{Prompt: "go-fixture prompt", Resolution: "480x640", DurationSeconds: &duration})
	if err != nil || job.ID != "go-test/path%2f+" || job.Model != HighspeedModel || posts.Load() != 1 {
		t.Fatalf("submission did not return exactly one pollable handle: %v", err)
	}
	for _, bad := range []string{"", "go/..", "%2e%2E", "go/", "a//b", "go?x=3", "go#example"} {
		if _, err := bound.GetStatus(t.Context(), bad); !errors.Is(err, aivideo.ErrInput) {
			t.Fatal("invalid handle reached the status endpoint")
		}
	}
	var statuses []aivideo.JobStatus
	for _, state := range []aivideo.State{aivideo.Pending, aivideo.Processing, aivideo.Completed, aivideo.Failed, aivideo.Failed} {
		status, err := bound.GetStatus(t.Context(), job.ID)
		if err != nil || status.Status != state || status.ID != job.ID {
			t.Fatalf("unexpected %s state: %v", state, err)
		}
		statuses = append(statuses, status)
		switch polls.Load() {
		case 1:
			if status.CreatedAt != "2023-11-14T22:13:20.000Z" {
				t.Fatal("job creation time changed representation")
			}
		case 2:
			if status.CompletedAt != "" {
				t.Fatal("a running job has a terminal timestamp")
			}
		case 3:
			if status.CompletedAt != "2023-11-14T22:13:22.123Z" || status.Result == nil ||
				status.Result.MIMEType != "video/mp4" || status.Result.DurationSeconds == nil || *status.Result.DurationSeconds != 4 {
				t.Fatal("terminal video metadata changed")
			}
		case 4:
			if status.Error == nil || status.Error.Type != "cancelled" {
				t.Fatal("cancelled jobs must surface as terminal errors")
			}
		case 5:
			if status.Error == nil || status.Error.Type != "101" || strings.Contains(status.Error.Message, "private") {
				t.Fatal("failed task lost its safe error code")
			}
		}
	}
	if _, err := bound.GetStatus(t.Context(), job.ID); !errors.Is(err, aivideo.ErrResponse) {
		t.Fatal("a completed job with a missing video was accepted")
	}
	_, err = bound.GetStatus(t.Context(), job.ID)
	var failure *Failure
	if !errors.As(err, &failure) || failure.Status != http.StatusTooManyRequests || failure.Code != "rate_limited" || strings.Contains(err.Error(), "private") {
		t.Fatal("safe vendor status or rate limit code was lost")
	}
	t.Run("published_provider", func(t *testing.T) {
		directory := os.Getenv("MOLECULE_TEST_MINIMAX_VIDEO_NODE_DIR")
		if directory == "" {
			t.Skip("requires the published TypeScript MiniMax video bond")
		}
		if !filepath.IsAbs(directory) {
			t.Fatal("configure an absolute path for the MiniMax video reference")
		}
		const firstFramePNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jR+QAAAAASUVORK5CYII="
		frameBody, err := generationRequest(aivideo.GenerateParams{
			Prompt: "go-first-frame fixture", Model: MaxModel, Width: 1024, Height: 768,
			Image: &aivideo.Media{Base64: firstFramePNG},
		}, Config{PromptExpansionMode: Quality})
		if err != nil {
			t.Fatal(err)
		}
		fixture, err := json.Marshal(map[string]any{
			"body": <-requestBody, "frameBody": frameBody, "firstFrame": firstFramePNG,
			"replies": queryReplies, "job": job, "statuses": statuses[:4],
			"secrets": SecretDefinitions(), "missing": configError.Error(),
		})
		if err != nil {
			t.Fatal(err)
		}
		command := exec.CommandContext(t.Context(), "node", "--input-type=module", "--eval", miniMaxVideoPublished)
		command.Dir = directory
		command.Env = []string{"PATH=" + os.Getenv("PATH"), "GO_MINIMAX_VIDEO_FIXTURE=" + string(fixture)}
		if err := command.Run(); err != nil {
			t.Fatal("the published provider disagreed with the Go video wire or lifecycle")
		}
	})
}

const miniMaxVideoPublished = `
import assert from 'node:assert/strict';
import {createProvider,aiVideoGenerationMinimaxSecretDefinitions} from '@molecule/api-ai-video-generation-minimax';
const go = JSON.parse(process.env.GO_MINIMAX_VIDEO_FIXTURE);
assert.deepEqual(aiVideoGenerationMinimaxSecretDefinitions, go.secrets);
const provider = createProvider();
await assert.rejects(provider.getStatus('go-model'), error =>
  error.statusCode === 503 && error.errorKey === 'config.notConfigured' && error.message === go.missing);
Object.assign(process.env, {MINIMAX_API_KEY:'go-fixture-key', MINIMAX_VIDEO_MODEL:'MiniMax-H3-Highspeed'});
let reads=0, writes=0;
globalThis.fetch=async (url, options) => {
  assert.equal(new Headers(options.headers).get('Authorization'), 'Bearer go-fixture-key');
  if (options.method === 'POST') {
    writes++;
    assert.equal(String(url), 'https://api.minimax.io/v2/video_generation');
    assert.deepEqual(JSON.parse(options.body), writes === 1 ? go.body : go.frameBody);
    return Response.json({task_id:go.job.id});
  }
  assert.equal(options.method, 'GET');
  assert.equal(String(url), 'https://api.minimax.io/v2/query/video_generation/go-test/path%252f%2B');
  return Response.json(go.replies[reads++]);
};
assert.deepEqual(await provider.generate({prompt:'go-fixture prompt',resolution:'480x640',durationSeconds:4.1}), go.job);
const frameProvider = createProvider({promptExpansionMode:'quality'});
assert.deepEqual(await frameProvider.generate({prompt:'go-first-frame fixture',model:'MiniMax-H3-Max',width:1024,height:768,
  image:Buffer.from(go.firstFrame,'base64')}), {...go.job,model:'MiniMax-H3-Max'});
for (const status of go.statuses) assert.deepEqual(await provider.getStatus(go.job.id), status);
assert.equal((await provider.getStatus(go.job.id)).error.type, '101');
await assert.rejects(provider.getStatus(go.job.id), error => error.status === 502);
assert.equal(reads, 6);
assert.equal(writes, 2);
`

func TestMiniMaxVideoLive(t *testing.T) {
	if os.Getenv("MOLECULE_TEST_MINIMAX_VIDEO") != "1" || os.Getenv("MINIMAX_API_KEY") == "" {
		t.Skip("requires an explicitly enabled MiniMax video credential")
	}
	duration := 4.0
	verifyLiveVideo(t, aivideo.GenerateParams{Prompt: "A single blue circle glides left to right across a plain white background. Static camera. Simple abstract animation.",
		Model: LiteModel, Width: 640, Height: 480, DurationSeconds: &duration})
}

func TestMiniMaxVideoFirstFrameLive(t *testing.T) {
	if os.Getenv("MOLECULE_TEST_MINIMAX_VIDEO_FIRST_FRAME") != "1" || os.Getenv("MINIMAX_API_KEY") == "" {
		t.Skip("requires an explicitly enabled MiniMax first-frame video credential")
	}
	frame := image.NewRGBA(image.Rect(0, 0, 640, 480))
	draw.Draw(frame, frame.Bounds(), image.NewUniform(color.RGBA{R: 244, G: 239, B: 214, A: 255}), image.Point{}, draw.Src)
	draw.Draw(frame, image.Rect(70, 165, 220, 315), image.NewUniform(color.RGBA{R: 38, G: 93, B: 181, A: 255}), image.Point{}, draw.Src)
	var data bytes.Buffer
	if err := png.Encode(&data, frame); err != nil {
		t.Fatal("could not construct the generated first-frame fixture")
	}
	duration := 4.0
	verifyLiveVideo(t, aivideo.GenerateParams{
		Prompt: "The blue square slowly slides toward the right. Fixed camera, plain background, no text.",
		Model:  HighspeedModel, Width: 640, Height: 480, DurationSeconds: &duration,
		Image: &aivideo.Media{Data: data.Bytes()},
	})
}

func verifyLiveVideo(t *testing.T, parameters aivideo.GenerateParams) {
	t.Helper()
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Minute)
	defer cancel()
	provider := New(Config{BaseURL: DefaultBaseURL, Timeout: 30 * time.Second})
	job, err := provider.Generate(ctx, parameters)
	if err != nil {
		t.Fatal(err)
	}
	interval := time.NewTicker(10 * time.Second)
	defer interval.Stop()
	for {
		select {
		case <-ctx.Done():
			t.Fatal("MiniMax video job did not reach a terminal state in time")
		case <-interval.C:
			status, err := provider.GetStatus(ctx, job.ID)
			if err != nil {
				t.Fatal(err)
			}
			switch status.Status {
			case aivideo.Completed:
				verifyMP4(t, ctx, status.Result.URL)
				return
			case aivideo.Failed:
				t.Fatal("MiniMax video reported a terminal failure")
			}
		}
	}
}

func verifyMP4(t *testing.T, ctx context.Context, address string) {
	t.Helper()
	client := &http.Client{Timeout: 45 * time.Second, CheckRedirect: func(request *http.Request, via []*http.Request) error {
		if len(via) >= 5 || !mediaURL(request.URL.String()) || request.URL.Scheme != "https" {
			return http.ErrUseLastResponse
		}
		return nil
	}}
	if !strings.HasPrefix(address, "https://") {
		t.Fatal("video URL did not use HTTPS")
	}
	request, err := http.NewRequestWithContext(ctx, http.MethodGet, address, nil)
	if err != nil {
		t.Fatal("invalid video download URL")
	}
	request.Header.Set("Range", "bytes=0-63")
	response, err := client.Do(request)
	if err != nil {
		t.Fatal("video download failed")
	}
	defer response.Body.Close()
	if response.StatusCode != http.StatusOK && response.StatusCode != http.StatusPartialContent {
		t.Fatalf("video download returned HTTP %d", response.StatusCode)
	}
	data := make([]byte, 12)
	if _, err = io.ReadFull(response.Body, data); err != nil || string(data[4:8]) != "ftyp" {
		t.Fatal("vendor download did not contain an MP4 header")
	}
}
