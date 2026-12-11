package animationrenderer

import (
	"context"
	"encoding/json"
	"errors"
	"regexp"
	"slices"
	"sync"

	"github.com/molecule-dev/molecule/go/internal/uuid"
)

type JobStatus string

const (
	Queued    JobStatus = "queued"
	Rendering JobStatus = "rendering"
	Complete  JobStatus = "complete"
	Cancelled JobStatus = "cancelled"
	Failed    JobStatus = "failed"
)

var (
	ErrQueueFull = errors.New("animation: render queue is full")
	ErrJobID     = errors.New("animation: invalid or duplicate job ID")
	jobID        = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$`)
)

const (
	maxDocumentBytes = 2 << 20
	maxResultsBytes  = 128 << 20
)

type JobSnapshot struct {
	ID             string    `json:"id"`
	Status         JobStatus `json:"status"`
	Format         Format    `json:"format"`
	TotalFrames    int       `json:"totalFrames"`
	FramesRendered int       `json:"framesRendered"`
	ContentType    string    `json:"contentType,omitempty"`
	Extension      string    `json:"extension,omitempty"`
	Error          string    `json:"error,omitempty"`
}

type JobRunner func(context.Context, Document, Options, func(int)) (Result, error)

type QueueOptions struct {
	Concurrency int
	MaxJobs     int
	Run         JobRunner
}

type jobKey struct{ owner, id string }

// Queue keeps bounded pending work and evicts older finished results under pressure.
type Queue struct {
	mu          sync.Mutex
	options     QueueOptions
	jobs        map[jobKey]*Job
	order       []*Job
	waiting     []*Job
	running     int
	resultBytes int
}

type Job struct {
	queue    *Queue
	snapshot JobSnapshot
	initial  JobSnapshot
	owner    string
	document Document
	options  Options
	ctx      context.Context
	cancel   context.CancelFunc
	done     chan struct{}
	result   Result
	err      error
}

func NewQueue(options QueueOptions) (*Queue, error) {
	if options.Concurrency == 0 {
		options.Concurrency = 1
	}
	if options.MaxJobs == 0 {
		options.MaxJobs = 32
	}
	if options.Run == nil || options.Concurrency < 1 || options.Concurrency > 8 ||
		options.MaxJobs < options.Concurrency || options.MaxJobs > 256 {
		return nil, ErrDocument
	}
	return &Queue{options: options, jobs: make(map[jobKey]*Job)}, nil
}

// Queue creates an independent job queue with this renderer's adapters and concurrency.
func (r *Renderer) Queue(maxJobs int) (*Queue, error) {
	return NewQueue(QueueOptions{Concurrency: min(8, cap(r.gate)), MaxJobs: maxJobs, Run: r.render})
}

// Submit captures a document for deferred rendering. An empty ID selects a unique ID.
func (q *Queue) Submit(id string, doc Document, options Options) (*Job, error) {
	return q.submit("", id, doc, options)
}

func (q *Queue) submit(owner, id string, doc Document, options Options) (*Job, error) {
	if id == "" {
		id = uuid.New()
	}
	if !jobID.MatchString(id) {
		return nil, ErrJobID
	}
	raw, err := json.Marshal(doc)
	var owned Document
	if err != nil || len(raw) > maxDocumentBytes || json.Unmarshal(raw, &owned) != nil {
		return nil, ErrDocument
	}
	size, fps, frames, format, err := plan(owned, options)
	if err != nil {
		return nil, err
	}
	q.mu.Lock()
	defer q.mu.Unlock()
	key := jobKey{owner, id}
	if q.jobs[key] != nil {
		return nil, ErrJobID
	}
	if len(q.jobs) == q.options.MaxJobs && !q.evictFinished(nil) {
		return nil, ErrQueueFull
	}
	ctx, cancel := context.WithCancel(context.Background())
	job := &Job{queue: q, snapshot: JobSnapshot{ID: id, Status: Queued, Format: format, TotalFrames: frames},
		owner: owner, document: owned, options: Options{Format: format, Resolution: &size, FPS: fps}, ctx: ctx, cancel: cancel, done: make(chan struct{})}
	q.jobs[key] = job
	q.order = append(q.order, job)
	q.waiting = append(q.waiting, job)
	q.dispatch()
	job.initial = job.snapshot
	return job, nil
}

func (j *Job) Snapshot() JobSnapshot {
	j.queue.mu.Lock()
	defer j.queue.mu.Unlock()
	return j.snapshot
}

// Wait reads a caller-owned result. Cancelling a wait leaves the job running.
func (j *Job) Wait(ctx context.Context) (Result, error) {
	select {
	case <-j.done:
		result := j.result
		result.Buffer = slices.Clone(result.Buffer)
		return result, j.err
	case <-ctx.Done():
		return Result{}, ctx.Err()
	}
}

func (q *Queue) Snapshot(id string) (JobSnapshot, bool) {
	q.mu.Lock()
	defer q.mu.Unlock()
	if job := q.jobs[jobKey{id: id}]; job != nil {
		return job.snapshot, true
	}
	return JobSnapshot{}, false
}

// Result returns a caller-owned copy of a completed job's output buffer.
func (q *Queue) Result(id string) (Result, bool) {
	q.mu.Lock()
	defer q.mu.Unlock()
	job := q.jobs[jobKey{id: id}]
	if job == nil || job.snapshot.Status != Complete {
		return Result{}, false
	}
	result := job.result
	result.Buffer = slices.Clone(result.Buffer)
	return result, true
}

func (q *Queue) Cancel(id string) bool {
	q.mu.Lock()
	defer q.mu.Unlock()
	return q.cancelJob(q.jobs[jobKey{id: id}])
}

func (q *Queue) cancelJob(job *Job) bool {
	if job == nil || job.snapshot.Status != Queued && job.snapshot.Status != Rendering {
		return false
	}
	if job.snapshot.Status == Queued {
		q.waiting = slices.DeleteFunc(q.waiting, func(other *Job) bool { return job == other })
		job.document, job.options = Document{}, Options{}
	}
	job.snapshot.Status, job.err = Cancelled, context.Canceled
	job.cancel()
	close(job.done)
	return true
}

func (q *Queue) dispatch() {
	for q.running < q.options.Concurrency && len(q.waiting) > 0 {
		job := q.waiting[0]
		q.waiting[0], q.waiting = nil, q.waiting[1:]
		job.snapshot.Status = Rendering
		q.running++
		go q.execute(job)
	}
}

func (q *Queue) execute(job *Job) {
	result, err := q.render(job)
	q.mu.Lock()
	defer q.mu.Unlock()
	q.running--
	job.document, job.options = Document{}, Options{}
	if job.snapshot.Status == Rendering {
		q.complete(job, result, err)
	}
	q.dispatch()
}

func (q *Queue) render(job *Job) (result Result, err error) {
	defer func() {
		if recover() != nil {
			result, err = Result{}, ErrRender
		}
	}()
	return q.options.Run(job.ctx, job.document, job.options, func(frame int) {
		q.mu.Lock()
		defer q.mu.Unlock()
		if job.snapshot.Status == Rendering {
			job.snapshot.FramesRendered = min(job.snapshot.TotalFrames, max(frame, job.snapshot.FramesRendered))
		}
	})
}

func (q *Queue) complete(job *Job, result Result, err error) {
	defer close(job.done)
	defer job.cancel()
	if err == nil && len(result.Buffer) <= maxResultsBytes {
		for q.resultBytes+len(result.Buffer) > maxResultsBytes && q.evictFinished(job) {
		}
		job.snapshot.Status = Complete
		job.snapshot.FramesRendered = job.snapshot.TotalFrames
		job.snapshot.ContentType, job.snapshot.Extension = result.ContentType, result.Extension
		result.Buffer = slices.Clone(result.Buffer)
		job.result = result
		q.resultBytes += len(result.Buffer)
		return
	}
	job.snapshot.Status, job.err = Failed, ErrRender
	if errors.Is(err, ErrAdapter) {
		job.err = ErrAdapter
	} else if errors.Is(err, ErrDocument) {
		job.err = ErrDocument
	}
	job.snapshot.Error = job.err.Error()
}

func (q *Queue) evictFinished(protected *Job) bool {
	for index, job := range q.order {
		if job == protected || job.snapshot.Status == Queued || job.snapshot.Status == Rendering {
			continue
		}
		delete(q.jobs, jobKey{job.owner, job.snapshot.ID})
		q.order = slices.Delete(q.order, index, index+1)
		q.resultBytes -= len(job.result.Buffer)
		return true
	}
	return false
}
