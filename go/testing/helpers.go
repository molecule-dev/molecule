package testkit

import (
	"context"
	"crypto/rand"
	"errors"
	"strings"
	"sync"
	"time"

	"github.com/molecule-dev/molecule/go/internal/uuid"
)

func Wait(ctx context.Context, delay time.Duration) error {
	if delay <= 0 {
		return ctx.Err()
	}
	timer := time.NewTimer(delay)
	defer timer.Stop()
	select {
	case <-timer.C:
		return nil
	case <-ctx.Done():
		return ctx.Err()
	}
}

func WaitFor(ctx context.Context, interval time.Duration, predicate func() bool) error {
	if predicate == nil {
		return errors.New("testkit: wait predicate required")
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	if _, hasDeadline := ctx.Deadline(); !hasDeadline {
		var cancel context.CancelFunc
		ctx, cancel = context.WithTimeout(ctx, 5*time.Second)
		defer cancel()
	}
	if interval <= 0 {
		interval = 100 * time.Millisecond
	}
	for {
		if predicate() {
			return nil
		}
		if err := ctx.Err(); err != nil {
			return err
		}
		if err := Wait(ctx, interval); err != nil {
			if errors.Is(err, context.DeadlineExceeded) && predicate() {
				return nil
			}
			return err
		}
	}
}

// ExpectError returns a matching error from an operation, including wrapped errors.
// Use error as E to accept any error.
func ExpectError[E error](operation func() error) (E, error) {
	var zero E
	if operation == nil {
		return zero, errors.New("testkit: operation required")
	}
	err := operation()
	if err == nil {
		return zero, errors.New("testkit: expected operation to return an error")
	}
	if matched, ok := errors.AsType[E](err); ok {
		return matched, nil
	}
	return zero, errors.Join(errors.New("testkit: unexpected error type"), err)
}

type Deferred[T any] struct {
	done  chan struct{}
	once  sync.Once
	value T
	err   error
}

func NewDeferred[T any]() *Deferred[T] { return &Deferred[T]{done: make(chan struct{})} }

func (d *Deferred[T]) Finish(value T, err error) {
	d.once.Do(func() { d.value, d.err = value, err; close(d.done) })
}

func (d *Deferred[T]) Await(ctx context.Context) (T, error) {
	select {
	case <-d.done:
		return d.value, d.err
	default:
	}
	select {
	case <-d.done:
		return d.value, d.err
	case <-ctx.Done():
		var zero T
		return zero, ctx.Err()
	}
}

type Call[A, R any] struct {
	Argument A
	Result   R
	Returned bool
}

type Spy[A, R any] struct {
	mu    sync.Mutex
	next  func(A) R
	calls []*Call[A, R]
}

func NewSpy[A, R any](function func(A) R) *Spy[A, R] { return &Spy[A, R]{next: function} }

func (s *Spy[A, R]) Invoke(argument A) R {
	call := &Call[A, R]{Argument: argument}
	s.mu.Lock()
	s.calls = append(s.calls, call)
	s.mu.Unlock()
	var result R
	if s.next != nil {
		result = s.next(argument)
	}
	s.mu.Lock()
	call.Result, call.Returned = result, true
	s.mu.Unlock()
	return result
}

func (s *Spy[A, R]) Calls() []Call[A, R] {
	s.mu.Lock()
	defer s.mu.Unlock()
	var calls []Call[A, R]
	for _, call := range s.calls {
		calls = append(calls, *call)
	}
	return calls
}

func (s *Spy[A, R]) Count() int {
	s.mu.Lock()
	defer s.mu.Unlock()
	return len(s.calls)
}

func (s *Spy[A, R]) Reset() {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.calls = nil
}

func RandomString(length int) string {
	if length <= 0 {
		return ""
	}
	var result strings.Builder
	for result.Len() < length {
		part := strings.ToLower(rand.Text())
		result.WriteString(part[:min(len(part), length-result.Len())])
	}
	return result.String()
}

func RandomEmail() string { return "go-" + RandomString(12) + "@example.invalid" }
func RandomUUID() string  { return uuid.New() }

func Many[T any](count int, create func(int) T) []T {
	if count <= 0 {
		return []T{}
	}
	values := make([]T, count)
	for i := range values {
		values[i] = create(i)
	}
	return values
}
