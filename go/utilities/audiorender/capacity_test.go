package audiorender

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/queue/memory"
	"github.com/molecule-dev/molecule/go/core/queue"
)

type dispatchFailureQueue struct {
	queue.Queue
	onSend func(queue.Message)
}

func (q dispatchFailureQueue) Send(_ context.Context, message queue.Message) (string, error) {
	q.onSend(message)
	return "", errors.New("go-dispatch-fixture")
}

func TestAudioDispatchFailureReleasesReservation(t *testing.T) {
	provider, err := memory.New(memory.Config{})
	if err != nil {
		t.Fatal(err)
	}
	defer provider.Close()
	handle, err := provider.Create(t.Context(), "go-audio-dispatch", queue.Options{})
	if err != nil {
		t.Fatal(err)
	}
	renderer, err := Open(Config{MediaRoot: t.TempDir(), OutputRoot: t.TempDir()})
	if err != nil {
		t.Fatal(err)
	}
	var jobs *Jobs
	failure := dispatchFailureQueue{Queue: handle, onSend: func(message queue.Message) {
		if status, found := jobs.Status(message.ID); !found || status.Status != Queued {
			t.Fatal("the queued job must be observable before a provider can deliver it")
		}
	}}
	jobs, err = NewJobs(renderer, failure)
	if err != nil {
		t.Fatal(err)
	}
	for range 3 {
		state, err := jobs.Enqueue(t.Context(), Session{Duration: .05}, Options{Format: WAV})
		if !errors.Is(err, ErrDispatch) || state.Status != Failed || state.FinishedAt.IsZero() {
			t.Fatalf("incorrect enqueue failure state: %v", err)
		}
		if _, found := jobs.Status(state.ID); found || len(jobs.jobs) != 0 || jobs.retainedBytes != 0 {
			t.Fatal("failed delivery retained a job or its reserved capacity")
		}
	}
}

func TestAudioCapacityProtectsActiveJobsAndReturnsBackpressure(t *testing.T) {
	provider, err := memory.New(memory.Config{})
	if err != nil {
		t.Fatal(err)
	}
	defer provider.Close()
	handle, err := provider.Create(t.Context(), "go-audio-capacity", queue.Options{})
	if err != nil {
		t.Fatal(err)
	}
	renderer, err := Open(Config{MediaRoot: t.TempDir(), OutputRoot: t.TempDir()})
	if err != nil {
		t.Fatal(err)
	}
	jobs, err := NewJobs(renderer, handle)
	if err != nil {
		t.Fatal(err)
	}
	for i := range maxRetainedJobs {
		id := fmt.Sprintf("go-job-%04d", i)
		if !jobs.admit(id, &job{state: Job{ID: id, Status: Queued}, session: []byte(`{}`)}) {
			t.Fatalf("job %d rejected below capacity", i)
		}
	}
	if _, err := jobs.Enqueue(t.Context(), Session{Duration: .05}, Options{Format: WAV}); !errors.Is(err, ErrJobCapacity) {
		t.Fatalf("an overflowing job returned %v", err)
	}
	handler, err := NewHTTP(jobs, RouteOptions{Authorize: func(*http.Request) (string, bool) { return "go-owner", true }})
	if err != nil {
		t.Fatal(err)
	}
	request := httptest.NewRequestWithContext(t.Context(), http.MethodPost, "/render/audio", strings.NewReader(`{"session":{"duration":0.05,"channels":[]},"options":{"format":"wav"}}`))
	response := httptest.NewRecorder()
	handler.ServeHTTP(response, request)
	if response.Code != http.StatusTooManyRequests || response.Header().Get("Retry-After") != "1" {
		t.Fatalf("full renderer returned HTTP %d without backpressure", response.Code)
	}
	if !jobs.Cancel("go-job-0000") {
		t.Fatal("queued job could not be cancelled")
	}
	newJob, err := jobs.Enqueue(t.Context(), Session{Duration: .05}, Options{Format: WAV})
	if err != nil || newJob.Status != Queued {
		t.Fatalf("renderer did not reclaim a finished slot: %v", err)
	}
	if _, found := jobs.Status("go-job-0000"); found {
		t.Fatal("evicted job remained visible")
	}
	if _, found := jobs.Status("go-job-0001"); !found {
		t.Fatal("an unrelated queued job was evicted")
	}
}

func TestAudioCapacityBoundsRetainedSessionBytes(t *testing.T) {
	const sessionSize = 1 << 20
	large := []byte(`"` + strings.Repeat("x", sessionSize-2) + `"`)
	jobs := &Jobs{jobs: make(map[string]*job)}
	for i := range maxRetainedSessionBytes / sessionSize {
		id := fmt.Sprintf("go-large-%03d", i)
		if !jobs.admit(id, &job{state: Job{ID: id, Status: Queued}, session: large}) {
			t.Fatalf("job %d rejected below the byte limit", i)
		}
	}
	active := jobs.jobs["go-large-000"]
	active.state.Status, active.state.FinishedAt = Cancelled, time.Now()
	active.cancel = func() {}
	entry := &job{state: Job{ID: "go-next", Status: Queued}, session: []byte(`{}`)}
	if jobs.admit(entry.state.ID, entry) || jobs.retainedBytes != maxRetainedSessionBytes {
		t.Fatal("an active encoder's cancellation was evicted or the byte limit was bypassed")
	}
	active.cancel = nil
	if !jobs.admit(entry.state.ID, entry) || jobs.retainedBytes != maxRetainedSessionBytes-sessionSize+len(entry.session) {
		t.Fatal("admitting a job did not reclaim the completed cancellation's bytes")
	}
}
