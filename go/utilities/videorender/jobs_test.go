package videorender

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/queue/memory"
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
