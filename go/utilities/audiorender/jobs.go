package audiorender

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"sync"
	"time"

	"github.com/google/uuid"
	"github.com/molecule-dev/molecule/go/core/queue"
)

type JobStatus string

const (
	Queued     JobStatus = "queued"
	Processing JobStatus = "processing"
	Completed  JobStatus = "completed"
	Failed     JobStatus = "failed"
	Cancelled  JobStatus = "cancelled"
)

var ErrDispatch = errors.New("audio render: could not enqueue the job")

type Job struct {
	ID         string    `json:"id"`
	Status     JobStatus `json:"status"`
	QueueName  string    `json:"queueName"`
	OutputPath string    `json:"outputPath"`
	Format     Format    `json:"format"`
	Session    Session   `json:"session"`
	Options    Options   `json:"options"`
	EnqueuedAt time.Time `json:"enqueuedAt"`
	StartedAt  time.Time `json:"startedAt,omitzero"`
	FinishedAt time.Time `json:"finishedAt,omitzero"`
	Error      string    `json:"error,omitempty"`
}

type job struct {
	state   Job
	session json.RawMessage
	cancel  context.CancelFunc
	owner   string
}

// Jobs uses the application's queue and tracks renders in one worker process.
// Enqueue, status queries, and the worker share the same Jobs instance.
type Jobs struct {
	renderer *Renderer
	queue    queue.Queue
	mu       sync.Mutex
	jobs     map[string]*job
}

func NewJobs(renderer *Renderer, handle queue.Queue) (*Jobs, error) {
	if renderer == nil || handle == nil {
		return nil, ErrOptions
	}
	return &Jobs{renderer: renderer, queue: handle, jobs: map[string]*job{}}, nil
}

type jobMessage struct {
	ID string `json:"jobId"`
}

func (jobs *Jobs) Enqueue(ctx context.Context, session Session, options Options) (Job, error) {
	return jobs.enqueue(ctx, session, options, "")
}

func (jobs *Jobs) enqueue(ctx context.Context, session Session, options Options, owner string) (Job, error) {
	if ctx.Err() != nil {
		return Job{}, ctx.Err()
	}
	options, err := normalize(options)
	if err != nil || options.OutputPath != "" {
		return Job{}, ErrOptions
	}
	id := uuid.NewString()
	if _, err := jobs.renderer.Build(session, options, filepath.Join(jobs.renderer.output, "go-audio-"+id)); err != nil {
		return Job{}, err
	}
	encoded, err := json.Marshal(session)
	if err != nil || len(encoded) > 1<<20 {
		return Job{}, ErrOptions
	}
	state := Job{ID: id, Status: Queued, QueueName: jobs.queue.Name(), Format: options.Format, Options: options, EnqueuedAt: time.Now().UTC(),
		OutputPath: filepath.Join(jobs.renderer.output, "go-audio-"+id+"."+string(options.Format))}
	msg, err := json.Marshal(jobMessage{id})
	if err != nil {
		return Job{}, ErrOptions
	}
	jobs.mu.Lock()
	jobs.jobs[id] = &job{state: state, session: encoded, owner: owner}
	jobs.mu.Unlock()
	if _, err := jobs.queue.Send(ctx, queue.Message{ID: id, Body: msg}); err != nil {
		jobs.mu.Lock()
		entry := jobs.jobs[id]
		if entry.state.Status == Queued {
			entry.state.Status, entry.state.FinishedAt, entry.state.Error = Failed, time.Now().UTC(), ErrDispatch.Error()
		}
		jobs.mu.Unlock()
		snapshot, _ := jobs.Status(id)
		if ctx.Err() != nil {
			return snapshot, ctx.Err()
		}
		return snapshot, ErrDispatch
	}
	return snapshot(state, encoded), nil
}

func snapshot(state Job, raw json.RawMessage) Job {
	_ = json.Unmarshal(raw, &state.Session)
	return state
}

func (jobs *Jobs) Status(id string) (Job, bool) {
	return jobs.status(id, "")
}

func (jobs *Jobs) status(id, owner string) (Job, bool) {
	jobs.mu.Lock()
	entry := jobs.jobs[id]
	if entry == nil || owner != "" && entry.owner != owner {
		jobs.mu.Unlock()
		return Job{}, false
	}
	state, input := entry.state, entry.session
	jobs.mu.Unlock()
	return snapshot(state, input), true
}

func (jobs *Jobs) Cancel(id string) bool {
	return jobs.cancel(id, "")
}

func (jobs *Jobs) cancel(id, owner string) bool {
	jobs.mu.Lock()
	defer jobs.mu.Unlock()
	entry := jobs.jobs[id]
	if entry == nil || owner != "" && entry.owner != owner || entry.state.Status != Queued && entry.state.Status != Processing {
		return false
	}
	entry.state.Status, entry.state.FinishedAt = Cancelled, time.Now().UTC()
	if entry.cancel != nil {
		entry.cancel()
	}
	return true
}

// Process accepts one scoped delivery. Completed or cancelled deliveries are idempotent.
func (jobs *Jobs) Process(ctx context.Context, message queue.Message) error {
	var payload jobMessage
	if json.Unmarshal(message.Body, &payload) != nil {
		return ErrOptions
	}
	if _, err := uuid.Parse(payload.ID); err != nil {
		return ErrOptions
	}
	jobs.mu.Lock()
	entry := jobs.jobs[payload.ID]
	if entry == nil || entry.state.Status != Queued {
		jobs.mu.Unlock()
		return nil
	}
	jobCtx, cancel := context.WithCancel(ctx)
	entry.cancel = cancel
	entry.state.Status, entry.state.StartedAt = Processing, time.Now().UTC()
	state, raw := entry.state, entry.session
	jobs.mu.Unlock()
	defer cancel()
	state = snapshot(state, raw)
	state.Options.OutputPath = state.OutputPath
	result, renderErr := jobs.renderer.Render(jobCtx, state.Session, state.Options)
	jobs.mu.Lock()
	defer jobs.mu.Unlock()
	entry.cancel = nil
	if entry.state.Status == Cancelled {
		if result != "" {
			os.Remove(result)
		}
		return nil
	}
	if ctx.Err() != nil && result == "" {
		entry.state.Status, entry.state.StartedAt = Queued, time.Time{}
		return ctx.Err()
	}
	entry.state.FinishedAt = time.Now().UTC()
	if renderErr != nil {
		entry.state.Status, entry.state.Error = Failed, renderErr.Error()
	} else {
		entry.state.Status = Completed
	}
	return nil
}

func (jobs *Jobs) RunWorker(ctx context.Context) error {
	return queue.Consume(ctx, jobs.queue, queue.ReceiveOptions{Limit: 1, Visibility: jobs.renderer.timeout + time.Minute},
		func(ctx context.Context, delivery queue.Delivery) error { return jobs.Process(ctx, delivery.Message()) })
}
