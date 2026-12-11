package audiorender

import (
	"context"
	"encoding/json"
	"errors"
	"path/filepath"
	"slices"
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
var ErrJobCapacity = errors.New("audio render: job capacity reached")

const maxRetainedJobs = 1024
const maxRetainedSessionBytes = 64 << 20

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
	renderer      *Renderer
	queue         queue.Queue
	mu            sync.Mutex
	jobs          map[string]*job
	retainedBytes int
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
	validate := jobs.renderer.remoteResolver(ctx, options.AllowRemoteSources, "")
	if _, err := jobs.renderer.build(session, options, filepath.Join(jobs.renderer.output, "go-audio-"+id), validate); err != nil {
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
	entry := &job{state: state, session: encoded, owner: owner}
	if !jobs.admit(id, entry) {
		return Job{}, ErrJobCapacity
	}
	if _, err := jobs.queue.Send(ctx, queue.Message{ID: id, Body: msg}); err != nil {
		jobs.mu.Lock()
		if entry.state.Status == Queued {
			entry.state.Status, entry.state.FinishedAt, entry.state.Error = Failed, time.Now().UTC(), ErrDispatch.Error()
			delete(jobs.jobs, id)
			jobs.retainedBytes -= len(entry.session)
		}
		state := entry.state
		jobs.mu.Unlock()
		if ctx.Err() != nil {
			return snapshot(state, encoded), ctx.Err()
		}
		return snapshot(state, encoded), ErrDispatch
	}
	return snapshot(state, encoded), nil
}

func (jobs *Jobs) admit(id string, entry *job) bool {
	jobs.mu.Lock()
	defer jobs.mu.Unlock()
	nextSize := jobs.retainedBytes + len(entry.session)
	if len(jobs.jobs) >= maxRetainedJobs || nextSize > maxRetainedSessionBytes {
		removeCount := 0
		finished := make([]*job, 0, len(jobs.jobs))
		for _, prior := range jobs.jobs {
			if !prior.state.FinishedAt.IsZero() && prior.cancel == nil {
				finished = append(finished, prior)
			}
		}
		slices.SortFunc(finished, func(left, right *job) int {
			return left.state.FinishedAt.Compare(right.state.FinishedAt)
		})
		for len(jobs.jobs)-removeCount >= maxRetainedJobs || nextSize > maxRetainedSessionBytes {
			if removeCount >= len(finished) {
				return false
			}
			nextSize -= len(finished[removeCount].session)
			removeCount++
		}
		for _, prior := range finished[:removeCount] {
			delete(jobs.jobs, prior.state.ID)
		}
	}
	jobs.jobs[id] = entry
	jobs.retainedBytes = nextSize
	return true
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
	staged, renderErr := jobs.renderer.stage(jobCtx, state.Session, state.Options)
	defer staged.discard()
	jobs.mu.Lock()
	defer jobs.mu.Unlock()
	entry.cancel = nil
	if entry.state.Status == Cancelled {
		return nil
	}
	if ctx.Err() != nil {
		entry.state.Status, entry.state.StartedAt = Queued, time.Time{}
		return ctx.Err()
	}
	if renderErr == nil {
		renderErr = staged.publish()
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
