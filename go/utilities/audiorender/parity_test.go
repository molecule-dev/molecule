package audiorender

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/molecule-dev/molecule/go/bonds/queue/memory"
	"github.com/molecule-dev/molecule/go/core/queue"
)

func TestAudioMissingEncoderAndEnvPrecedence(t *testing.T) {
	missing := filepath.Join(t.TempDir(), "go-missing-ffmpeg")
	t.Setenv("FFMPEG_PATH", missing)
	media, output := t.TempDir(), t.TempDir()
	renderer, err := Open(Config{MediaRoot: media, OutputRoot: output})
	if err != nil {
		t.Fatal(err)
	}
	if renderer.binary != missing {
		t.Fatalf("renderer did not honor FFMPEG_PATH: got %q, want %q", renderer.binary, missing)
	}
	if _, err := renderer.Render(t.Context(), Session{Duration: 0.1}, Options{Format: WAV}); !errors.Is(err, ErrFFmpegUnavailable) {
		t.Fatalf("missing encoder returned %v, want ErrFFmpegUnavailable", err)
	}

	provider, err := memory.New(memory.Config{})
	if err != nil {
		t.Fatal(err)
	}
	defer provider.Close()
	handle, err := provider.Create(t.Context(), "go-audio-missing", queue.Options{})
	if err != nil {
		t.Fatal(err)
	}
	jobs, err := NewJobs(renderer, handle)
	if err != nil {
		t.Fatal(err)
	}
	job, err := jobs.Enqueue(t.Context(), Session{Duration: 0.1}, Options{Format: WAV})
	if err != nil {
		t.Fatal(err)
	}
	deliveries, err := handle.Receive(t.Context(), queue.ReceiveOptions{Limit: 1})
	if err != nil || len(deliveries) != 1 {
		t.Fatalf("expected one queued job, got %d (%v)", len(deliveries), err)
	}
	if err := jobs.Process(t.Context(), deliveries[0].Message()); err != nil {
		t.Fatal(err)
	}
	status, found := jobs.Status(job.ID)
	if !found || status.Status != Failed || !strings.Contains(status.Error, "FFMPEG_PATH") || strings.Contains(status.Error, missing) || status.FinishedAt.IsZero() {
		t.Fatalf("unexpected failed job status: %+v", status)
	}
	if entries, err := os.ReadDir(output); err != nil || len(entries) != 0 {
		t.Fatalf("missing encoder left output artifacts: %v, %v", entries, err)
	}

	explicit, err := Open(Config{MediaRoot: media, OutputRoot: output, FFmpeg: "go-explicit-ffmpeg"})
	if err != nil || explicit.binary != "go-explicit-ffmpeg" {
		t.Fatalf("explicit FFmpeg did not override FFMPEG_PATH: %+v, %v", explicit, err)
	}
}

func TestAudioHTTPValidationAndRoutesParity(t *testing.T) {
	provider, err := memory.New(memory.Config{})
	if err != nil {
		t.Fatal(err)
	}
	defer provider.Close()
	handle, err := provider.Create(t.Context(), "go-audio-val", queue.Options{})
	if err != nil {
		t.Fatal(err)
	}
	media, output := t.TempDir(), t.TempDir()
	source := writeTone(t, media)
	renderer, err := Open(Config{MediaRoot: media, OutputRoot: output})
	if err != nil {
		t.Fatal(err)
	}
	jobs, err := NewJobs(renderer, handle)
	if err != nil {
		t.Fatal(err)
	}
	handler, err := NewHTTP(jobs, RouteOptions{
		Authorize: func(r *http.Request) (string, bool) {
			actor := r.Header.Get("X-Actor")
			return actor, actor != ""
		},
		Validate: func(_ context.Context, session Session, _ Options) error {
			if session.Duration > 10 {
				return errors.New("session duration exceeds tier limit")
			}
			return nil
		},
	})
	if err != nil {
		t.Fatal(err)
	}

	const badSession = "session has an invalid duration, masterVolume, channel or clip"
	cases := []struct {
		body string
		want string
	}{
		{`[]`, "Request body must be a JSON object"},
		{`{}`, "Request body must include `session` (an AudioSession object)"},
		{`{"session":{"duration":1,"channels":null}}`, "session.channels must be an array"},
		{`{"session":{"duration":1,"channels":[{"id":"a","clips":null}]}}`, badSession},
		{`{"session":{"duration":1,"channels":[{"id":"a","clips":[{"audioUrl":"x.wav","duration":1}]}]}}`, badSession},
		{`{"session":{"duration":1,"channels":[{"id":"a","clips":[{"audioUrl":"x.wav","startTime":0,"duration":1,"sourceOffset":null}]}]}}`, badSession},
		{`{"session":{"duration":1,"channels":[{"id":"a","muted":null,"clips":[]}]}}`, badSession},
		{`{"session":{"duration":1,"channels":[{"id":"a","volume":null,"clips":[]}]}}`, badSession},
		{`{"session":{"duration":1,"channels":[{"id":"a","effects":[{"kind":"gain","params":{"gain":true}}],"clips":[]}]}}`, badSession},
		{`{"session":{"duration":20,"channels":[]}}`, "session duration exceeds tier limit"},
	}
	for _, tc := range cases {
		rec := httptest.NewRecorder()
		req := httptest.NewRequest(http.MethodPost, "/render/audio", strings.NewReader(tc.body))
		req.Header.Set("X-Actor", "owner-1")
		handler.ServeHTTP(rec, req)
		var decoded map[string]string
		if rec.Code != http.StatusBadRequest || json.Unmarshal(rec.Body.Bytes(), &decoded) != nil || decoded["error"] != tc.want {
			t.Fatalf("body=%s => %d %s, want 400 %q", tc.body, rec.Code, rec.Body.String(), tc.want)
		}
	}

	// Missing :id parameter returns 400 on GET and DELETE.
	for _, method := range []string{http.MethodGet, http.MethodDelete} {
		rec := httptest.NewRecorder()
		req := httptest.NewRequest(method, "/render/jobs", nil)
		req.Header.Set("X-Actor", "owner-1")
		handler.ServeHTTP(rec, req)
		if rec.Code != http.StatusBadRequest || !strings.Contains(rec.Body.String(), "Missing :id parameter") {
			t.Fatalf("%s /render/jobs => %d %s", method, rec.Code, rec.Body.String())
		}
	}

	// Enqueue confines clip source path even when Validate is nil and scopes jobs per owner.
	noValidateHandler, err := NewHTTP(jobs, RouteOptions{
		Authorize: func(r *http.Request) (string, bool) {
			actor := r.Header.Get("X-Actor")
			return actor, actor != ""
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	body := fmt.Sprintf(`{"session":{"duration":0.2,"channels":[{"id":"ch1","clips":[{"audioUrl":%q,"startTime":0,"duration":0.1}]}]},"options":{"format":"wav","sampleRate":8000,"outputPath":"/tmp/evil.wav"}}`, filepath.Base(source))
	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodPost, "/render/audio", strings.NewReader(body))
	req.Header.Set("X-Actor", "owner-1")
	noValidateHandler.ServeHTTP(rec, req)
	var created jobResponseBody
	if rec.Code != http.StatusAccepted || json.Unmarshal(rec.Body.Bytes(), &created) != nil {
		t.Fatalf("enqueue failed: %d %s", rec.Code, rec.Body.String())
	}
	stored, ok := jobs.status(created.ID, "owner-1")
	if !ok || stored.Session.Channels[0].Clips[0].AudioURL != source || filepath.Dir(stored.OutputPath) != output {
		t.Fatalf("stored job did not confine clip or output path: %+v", stored)
	}

	// Owner scoping + cancel 200 -> 409 conflict.
	otherRec := httptest.NewRecorder()
	otherReq := httptest.NewRequest(http.MethodGet, "/render/jobs/"+created.ID, nil)
	otherReq.Header.Set("X-Actor", "owner-2")
	noValidateHandler.ServeHTTP(otherRec, otherReq)
	if otherRec.Code != http.StatusNotFound {
		t.Fatalf("cross-owner status => %d, want 404", otherRec.Code)
	}

	cancelRec := httptest.NewRecorder()
	cancelReq := httptest.NewRequest(http.MethodDelete, "/render/jobs/"+created.ID, nil)
	cancelReq.Header.Set("X-Actor", "owner-1")
	noValidateHandler.ServeHTTP(cancelRec, cancelReq)
	if cancelRec.Code != http.StatusOK || !strings.Contains(cancelRec.Body.String(), `"cancelled"`) {
		t.Fatalf("owner cancel => %d %s", cancelRec.Code, cancelRec.Body.String())
	}
	conflictRec := httptest.NewRecorder()
	conflictReq := httptest.NewRequest(http.MethodDelete, "/render/jobs/"+created.ID, nil)
	conflictReq.Header.Set("X-Actor", "owner-1")
	noValidateHandler.ServeHTTP(conflictRec, conflictReq)
	if conflictRec.Code != http.StatusConflict || !strings.Contains(conflictRec.Body.String(), "Job already cancelled") {
		t.Fatalf("repeat cancel => %d %s", conflictRec.Code, conflictRec.Body.String())
	}
}

func TestAudioStubWorkerRemoteAndLifecycle(t *testing.T) {
	if _, err := os.Stat("/bin/sh"); err != nil {
		t.Skip("/bin/sh is required for stub ffmpeg executable")
	}
	media, output := t.TempDir(), t.TempDir()
	toneBytes, err := os.ReadFile(writeTone(t, media))
	if err != nil {
		t.Fatal(err)
	}
	argsLog := filepath.Join(t.TempDir(), "args.txt")
	fakeFFmpeg := filepath.Join(t.TempDir(), "fake-ffmpeg")
	script := fmt.Sprintf(`#!/bin/sh
printf '%%s\n' "$@" > %q
for last; do :; done
printf 'RIFF\x24\x00\x00\x00WAVEfmt data' > "$last"
`, argsLog)
	if err := os.WriteFile(fakeFFmpeg, []byte(script), 0700); err != nil {
		t.Fatal(err)
	}

	var hits atomic.Int32
	stub := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits.Add(1)
		if r.URL.Path != "/clip.wav" {
			http.NotFound(w, r)
			return
		}
		_, _ = w.Write(toneBytes)
	}))
	defer stub.Close()

	renderer, err := Open(Config{
		MediaRoot:      media,
		OutputRoot:     output,
		FFmpeg:         fakeFFmpeg,
		MaxRemoteBytes: int64(len(toneBytes)),
		OpenRemote: func(ctx context.Context, target *url.URL) (io.ReadCloser, error) {
			req, err := http.NewRequestWithContext(ctx, http.MethodGet, target.String(), nil)
			if err != nil {
				return nil, err
			}
			resp, err := stub.Client().Do(req)
			if err != nil {
				return nil, err
			}
			if resp.StatusCode != http.StatusOK {
				_ = resp.Body.Close()
				return nil, ErrPath
			}
			return resp.Body, nil
		},
	})
	if err != nil {
		t.Fatal(err)
	}

	provider, err := memory.New(memory.Config{})
	if err != nil {
		t.Fatal(err)
	}
	defer provider.Close()
	handle, err := provider.Create(t.Context(), "go-audio-stub", queue.Options{})
	if err != nil {
		t.Fatal(err)
	}
	jobs, err := NewJobs(renderer, handle)
	if err != nil {
		t.Fatal(err)
	}

	session := Session{
		Duration: 0.2,
		Channels: []Channel{{
			ID:      "remote",
			Clips:   []Clip{{AudioURL: stub.URL + "/clip.wav", StartTime: 0.05, Duration: 0.1}},
			Effects: []Effect{{Kind: "reverb", Params: map[string]any{"delays": 40, "decays": 0.3}}, {Kind: "gain", Params: map[string]any{"value": "-3dB"}}},
		}},
	}
	// Remote source rejected without AllowRemoteSources.
	if _, err := jobs.Enqueue(t.Context(), session, Options{Format: WAV}); !errors.Is(err, ErrPath) {
		t.Fatalf("remote without opt-in returned %v", err)
	}
	queued, err := jobs.Enqueue(t.Context(), session, Options{Format: WAV, SampleRate: 8000, AllowRemoteSources: true})
	if err != nil || hits.Load() != 0 {
		t.Fatalf("enqueue failed or eagerly fetched remote audio: %v, hits=%d", err, hits.Load())
	}
	deliveries, err := handle.Receive(t.Context(), queue.ReceiveOptions{Limit: 1})
	if err != nil || len(deliveries) != 1 {
		t.Fatalf("receive failed: %v", err)
	}
	if err := jobs.Process(t.Context(), deliveries[0].Message()); err != nil {
		t.Fatal(err)
	}
	completed, ok := jobs.Status(queued.ID)
	if !ok || completed.Status != Completed || completed.StartedAt.IsZero() || completed.FinishedAt.IsZero() || hits.Load() != 1 {
		t.Fatalf("stub worker did not complete remote audio job: %+v hits=%d", completed, hits.Load())
	}
	// Duplicate delivery is idempotent and does not re-fetch.
	if err := jobs.Process(t.Context(), deliveries[0].Message()); err != nil || hits.Load() != 1 {
		t.Fatalf("duplicate delivery re-ran job: err=%v hits=%d", err, hits.Load())
	}
	// Verify recorded argv passed protocol_whitelist file & effects.
	logged, err := os.ReadFile(argsLog)
	if err != nil {
		t.Fatal(err)
	}
	argv := string(logged)
	for _, want := range []string{"-protocol_whitelist", "file", "adelay=50:all=1", "aecho=0.8:0.9:40:0.3", "volume=-3dB"} {
		if !strings.Contains(argv, want) {
			t.Fatalf("fake ffmpeg argv missing %q:\n%s", want, argv)
		}
	}
	// Verify overwrite protection on direct Render.
	if _, err := renderer.Render(t.Context(), Session{Duration: 0.1}, Options{Format: WAV, OutputPath: filepath.Base(completed.OutputPath)}); !errors.Is(err, ErrRender) {
		t.Fatalf("overwrite protection returned %v", err)
	}
}
