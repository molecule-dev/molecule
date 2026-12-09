package videorender

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/queue/memory"
	"github.com/molecule-dev/molecule/go/core/queue"
)

func videoJobs(t *testing.T) (*Jobs, string) {
	t.Helper()
	output := t.TempDir()
	renderer, err := Open(Config{MediaRoot: t.TempDir(), OutputRoot: output, Timeout: time.Minute})
	if err != nil {
		t.Fatal(err)
	}
	provider := &memory.Provider{}
	queue, err := provider.Queue(t.Context(), "go-video-render")
	if err != nil {
		t.Fatal(err)
	}
	jobs, err := NewJobs(renderer, queue)
	if err != nil {
		t.Fatal(err)
	}
	return jobs, output
}

func TestVideoHTTPJobsAreOwnerScoped(t *testing.T) {
	jobs, _ := videoJobs(t)
	handler, err := Handler(jobs, HTTPOptions{Owner: func(r *http.Request) (string, bool) {
		account := r.Header.Get("X-Go-Test-Account")
		return account, account != ""
	}})
	if err != nil {
		t.Fatal(err)
	}
	request := func(owner, method, target, body string) *httptest.ResponseRecorder {
		task := httptest.NewRequestWithContext(t.Context(), method, target, strings.NewReader(body))
		task.Header.Set("X-Go-Test-Account", owner)
		response := httptest.NewRecorder()
		handler.ServeHTTP(response, task)
		return response
	}
	const timeline = `{"video":{"duration":1,"resolution":{"width":96,"height":64},"tracks":[]},"options":{"outputPath":"go-forged","queueName":"go-forged","jobId":"go-forged"}}`
	if response := request("", http.MethodPost, "/render", timeline); response.Code != http.StatusUnauthorized {
		t.Fatalf("anonymous render status %d", response.Code)
	}
	response := request("go-owner", http.MethodPost, "/render", timeline)
	var job Job
	if response.Code != http.StatusAccepted || json.Unmarshal(response.Body.Bytes(), &job) != nil || job.Status != Queued ||
		job.QueueName != "go-video-render" || !strings.HasPrefix(job.ID, "vrj_") {
		t.Fatalf("valid render request returned %d", response.Code)
	}
	path := "/render/jobs/" + job.ID
	if response := request("go-other", http.MethodGet, path, ""); response.Code != http.StatusNotFound || !strings.Contains(response.Body.String(), "Unknown jobId") {
		t.Fatalf("cross-owner status returned %d", response.Code)
	}
	if response := request("go-other", http.MethodPost, path+"/cancel", ""); response.Code != http.StatusNotFound {
		t.Fatalf("cross-owner cancel returned %d", response.Code)
	}
	if response := request("go-owner", http.MethodPost, path+"/cancel", ""); response.Code != http.StatusOK || !strings.Contains(response.Body.String(), "cancelled") {
		t.Fatalf("owner cancel returned %d", response.Code)
	}
}

func TestVideoMissingEncoderIsActionable(t *testing.T) {
	missing := filepath.Join(t.TempDir(), "go-missing-ffmpeg")
	t.Setenv("FFMPEG_PATH", missing)
	jobs, output := videoJobs(t)
	if jobs.renderer.config.FFmpeg != missing {
		t.Fatal("renderer did not honor FFMPEG_PATH")
	}
	input := Timeline{Duration: 0.5, Resolution: Resolution{96, 64}}
	if _, err := jobs.renderer.Render(t.Context(), input, Options{OutputPath: "go-missing.mp4"}); !errors.Is(err, ErrFFmpegUnavailable) {
		t.Fatalf("render with a missing encoder returned %v", err)
	}
	job, err := jobs.Enqueue(t.Context(), "go-owner", input, Options{})
	if err != nil {
		t.Fatal(err)
	}
	deliveries, err := jobs.queue.Receive(t.Context(), queue.ReceiveOptions{Limit: 1})
	if err != nil || len(deliveries) != 1 {
		t.Fatalf("expected one queued render, got %d, %v", len(deliveries), err)
	}
	if err := jobs.Process(t.Context(), deliveries[0].Message()); err != nil {
		t.Fatal(err)
	}
	status, found := jobs.Status("go-owner", job.ID)
	if !found || status.Status != Failed || !strings.Contains(status.Error, "FFMPEG_PATH") || strings.Contains(status.Error, missing) || status.FinishedAt.IsZero() {
		t.Fatalf("unexpected encoder failure status: %+v", status)
	}
	if entries, err := os.ReadDir(output); err != nil || len(entries) != 0 {
		t.Fatalf("encoder failure left workspace files: %v, %v", entries, err)
	}
	explicit, err := Open(Config{MediaRoot: output, OutputRoot: output, FFmpeg: "go-explicit-ffmpeg"})
	if err != nil || explicit.config.FFmpeg != "go-explicit-ffmpeg" {
		t.Fatal("explicit encoder did not override FFMPEG_PATH")
	}
}

func TestVideoWorkerProgressAndInFlightCancellation(t *testing.T) {
	if _, err := exec.LookPath("sleep"); err != nil {
		t.Skip("sleep is required for the controlled encoder fixture")
	}
	if _, err := os.Stat("/bin/sh"); err != nil {
		t.Skip("the controlled encoder fixture requires /bin/sh")
	}
	encoder := filepath.Join(t.TempDir(), "go-controlled-ffmpeg")
	if err := os.WriteFile(encoder, []byte("#!/bin/sh\nexec sleep 30\n"), 0700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("FFMPEG_PATH", encoder)
	jobs, output := videoJobs(t)
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	job, err := jobs.Enqueue(ctx, "go-owner", Timeline{Duration: 1, Resolution: Resolution{96, 64}}, Options{})
	if err != nil {
		t.Fatal(err)
	}
	done := make(chan error, 1)
	go func() { done <- jobs.RunWorker(ctx) }()
	t.Cleanup(func() {
		cancel()
		if err := <-done; err != nil && !errors.Is(err, context.Canceled) {
			t.Errorf("worker shutdown: %v", err)
		}
	})
	ticker := time.NewTicker(time.Millisecond)
	defer ticker.Stop()
	for {
		status, _ := jobs.Status("go-owner", job.ID)
		if status.Status == Rendering {
			if status.Progress == nil || *status.Progress != 0 || status.StartedAt.IsZero() {
				t.Fatalf("unexpected initial rendering state: %+v", status)
			}
			break
		}
		select {
		case <-ticker.C:
		case <-ctx.Done():
			t.Fatal("job never started")
		}
	}
	status, found := jobs.Cancel("go-owner", job.ID)
	if !found || status.Status != Cancelled || status.Progress != nil || status.FinishedAt.Before(status.StartedAt) {
		t.Fatalf("unexpected cancelled state: %+v", status)
	}
	deadline := time.NewTimer(time.Second)
	defer deadline.Stop()
	for {
		jobs.mu.Lock()
		active := jobs.jobs[job.ID].cancel != nil
		jobs.mu.Unlock()
		if !active {
			break
		}
		select {
		case <-ticker.C:
		case <-deadline.C:
			t.Fatal("cancelled encoder did not exit promptly")
		}
	}
	if entries, err := os.ReadDir(output); err != nil || len(entries) != 0 {
		t.Fatalf("cancelled encoder left workspace files: %v, %v", entries, err)
	}
}

func TestVideoQueueWorkerLive(t *testing.T) {
	if os.Getenv("MOLECULE_TEST_FFMPEG") != "1" {
		t.Skip("MOLECULE_TEST_FFMPEG is not configured")
	}
	jobs, output := videoJobs(t)
	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()
	input := Timeline{Duration: 0.5, Resolution: Resolution{96, 64}, Tracks: []Track{}}
	job, err := jobs.Enqueue(ctx, "go-owner", input, Options{})
	if err != nil {
		t.Fatal(err)
	}
	stopped, err := jobs.Enqueue(ctx, "go-owner", input, Options{})
	if err != nil {
		t.Fatal(err)
	}
	if state, found := jobs.Cancel("go-owner", stopped.ID); !found || state.Status != Cancelled {
		t.Fatal("preflight cancellation did not mark the delivery")
	}
	done := make(chan error, 1)
	go func() { done <- jobs.RunWorker(ctx) }()
	ticker := time.NewTicker(20 * time.Millisecond)
	defer ticker.Stop()
	for {
		state, _ := jobs.Status("go-owner", job.ID)
		if state.Status == Failed {
			t.Fatalf("video job failed: %s", state.Error)
		}
		if state.Status == Completed {
			if state.Progress == nil || *state.Progress != 1 || !strings.HasPrefix(state.OutputURL, "go-vrj_") || state.StartedAt.IsZero() || state.FinishedAt.Before(state.StartedAt) {
				t.Fatal("completion missing progress, scoped output, or timestamps")
			}
			contents, err := os.ReadFile(filepath.Join(output, state.OutputURL))
			if err != nil || len(contents) < 12 || !bytes.Equal(contents[4:8], []byte("ftyp")) {
				t.Fatalf("queued output is not MP4: %v", err)
			}
			if _, err := os.Stat(filepath.Join(output, "go-"+stopped.ID+".mp4")); !errors.Is(err, os.ErrNotExist) {
				t.Fatalf("cancelled output exists: %v", err)
			}
			break
		}
		select {
		case <-ticker.C:
		case <-ctx.Done():
			t.Fatal("video job did not complete in time")
		}
	}
	cancel()
	if err := <-done; err != nil && !errors.Is(err, context.Canceled) {
		t.Fatalf("worker shutdown: %v", err)
	}
}
