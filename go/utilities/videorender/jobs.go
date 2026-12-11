package videorender

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"sync"
	"time"

	"github.com/google/uuid"
	"github.com/molecule-dev/molecule/go/core/queue"
)

type State string

const (
	Queued    State = "queued"
	Rendering State = "rendering"
	Completed State = "completed"
	Failed    State = "failed"
	Cancelled State = "cancelled"
)

var ErrDispatch = errors.New("video render: could not enqueue the job")

type Job struct {
	ID        string `json:"jobId"`
	Status    State  `json:"status"`
	QueueName string `json:"queueName"`
}

type Status struct {
	Status     State     `json:"status"`
	Progress   *float64  `json:"progress,omitempty"`
	OutputURL  string    `json:"outputUrl,omitempty"`
	Error      string    `json:"error,omitempty"`
	StartedAt  time.Time `json:"startedAt,omitzero"`
	FinishedAt time.Time `json:"finishedAt,omitzero"`
}

type jobSpec struct {
	Timeline Timeline `json:"timeline"`
	Options  Options  `json:"options"`
}

type jobRecord struct {
	owner       string
	status      Status
	spec        []byte
	allowRemote bool
	cancel      context.CancelFunc
}

// Jobs runs a render queue with a shared in-process status store.
type Jobs struct {
	renderer *Renderer
	queue    queue.Queue
	mu       sync.Mutex
	jobs     map[string]*jobRecord
}

func NewJobs(renderer *Renderer, handle queue.Queue) (*Jobs, error) {
	if renderer == nil || handle == nil {
		return nil, ErrTimeline
	}
	return &Jobs{renderer: renderer, queue: handle, jobs: make(map[string]*jobRecord)}, nil
}

func (j *Jobs) Enqueue(ctx context.Context, owner string, timeline Timeline, options Options) (Job, error) {
	if err := ctx.Err(); err != nil {
		return Job{}, err
	}
	if owner == "" || len(owner) > 256 || options.OutputPath != "" {
		return Job{}, ErrTimeline
	}
	timeline, options, err := normalize(timeline, options)
	if err != nil {
		return Job{}, err
	}
	if err := validateTracks(timeline); err != nil {
		return Job{}, err
	}
	if err := j.renderer.checkSources(timeline, options); err != nil {
		return Job{}, err
	}
	encoded, err := json.Marshal(jobSpec{timeline, options})
	if err != nil || len(encoded) > 1<<20 {
		return Job{}, ErrTimeline
	}
	id := "vrj_" + uuid.NewString()
	queued := Job{ID: id, Status: Queued, QueueName: j.queue.Name()}
	message, _ := json.Marshal(struct {
		ID string `json:"jobId"`
	}{id})
	record := &jobRecord{owner: owner, status: Status{Status: Queued}, spec: encoded, allowRemote: options.AllowRemoteSources}
	j.mu.Lock()
	if len(j.jobs) >= 1024 {
		var oldest time.Time
		var evict string
		for id, prior := range j.jobs {
			if finished := prior.status.FinishedAt; !finished.IsZero() && prior.cancel == nil && (evict == "" || finished.Before(oldest)) {
				oldest, evict = finished, id
			}
		}
		if evict == "" {
			j.mu.Unlock()
			return Job{}, ErrDispatch
		}
		delete(j.jobs, evict)
	}
	j.jobs[id] = record
	j.mu.Unlock()
	if _, err := j.queue.Send(ctx, queue.Message{ID: id, Body: message}); err != nil {
		j.mu.Lock()
		if record.status.Status == Queued {
			record.status = Status{Status: Failed, Error: ErrDispatch.Error(), FinishedAt: time.Now().UTC()}
			record.spec = nil
			delete(j.jobs, id)
		}
		j.mu.Unlock()
		if err := ctx.Err(); err != nil {
			return Job{}, err
		}
		return Job{}, ErrDispatch
	}
	return queued, nil
}

func (j *Jobs) Status(owner, id string) (Status, bool) {
	j.mu.Lock()
	defer j.mu.Unlock()
	record := j.jobs[id]
	if record == nil || record.owner != owner {
		return Status{Status: Failed, Error: "Unknown jobId"}, false
	}
	return copyStatus(record.status), true
}

func (j *Jobs) Cancel(owner, id string) (Status, bool) {
	j.mu.Lock()
	defer j.mu.Unlock()
	record := j.jobs[id]
	if record == nil || record.owner != owner {
		return Status{Status: Failed, Error: "Unknown jobId"}, false
	}
	if record.status.Status == Queued || record.status.Status == Rendering {
		record.status.Status = Cancelled
		record.status.FinishedAt = time.Now().UTC()
		record.status.Progress = nil
		record.spec = nil
		if record.cancel != nil {
			record.cancel()
		}
	}
	return copyStatus(record.status), true
}

func copyStatus(input Status) Status {
	if input.Progress != nil {
		copy := *input.Progress
		input.Progress = &copy
	}
	return input
}

func (j *Jobs) Process(ctx context.Context, message queue.Message) error {
	var payload struct {
		ID string `json:"jobId"`
	}
	if json.Unmarshal(message.Body, &payload) != nil || payload.ID == "" || len(payload.ID) > 64 {
		return ErrTimeline
	}
	j.mu.Lock()
	record := j.jobs[payload.ID]
	if record == nil || record.status.Status != Queued {
		j.mu.Unlock()
		return nil
	}
	var spec jobSpec
	if json.Unmarshal(record.spec, &spec) != nil {
		record.status = Status{Status: Failed, Error: ErrTimeline.Error(), FinishedAt: time.Now().UTC()}
		record.spec = nil
		j.mu.Unlock()
		return nil
	}
	spec.Options.AllowRemoteSources = record.allowRemote
	work, cancel := context.WithCancel(ctx)
	record.cancel = cancel
	initialProgress := 0.0
	record.status = Status{Status: Rendering, Progress: &initialProgress, StartedAt: time.Now().UTC()}
	j.mu.Unlock()
	defer cancel()
	spec.Options.OutputPath = "go-" + payload.ID + "." + string(spec.Options.Format)
	output, err := j.renderer.render(work, spec.Timeline, spec.Options, func(progress float64) {
		j.mu.Lock()
		defer j.mu.Unlock()
		if record.status.Status == Rendering && (record.status.Progress == nil || progress > *record.status.Progress) {
			record.status.Progress = &progress
		}
	})
	j.mu.Lock()
	defer j.mu.Unlock()
	record.cancel = nil
	if record.status.Status == Cancelled {
		if output != "" {
			_ = os.Remove(output)
		}
		return nil
	}
	if ctx.Err() != nil && output == "" {
		record.status = Status{Status: Queued}
		return ctx.Err()
	}
	record.status.FinishedAt = time.Now().UTC()
	record.spec = nil
	if err != nil {
		record.status.Status, record.status.Error = Failed, err.Error()
		record.status.Progress = nil
		return nil
	}
	record.status.Status, record.status.OutputURL = Completed, spec.Options.OutputPath
	done := 1.0
	record.status.Progress = &done
	return nil
}

func (j *Jobs) RunWorker(ctx context.Context) error {
	return queue.Consume(ctx, j.queue, queue.ReceiveOptions{Limit: 1, Visibility: j.renderer.config.Timeout + time.Minute},
		func(ctx context.Context, delivery queue.Delivery) error { return j.Process(ctx, delivery.Message()) })
}
