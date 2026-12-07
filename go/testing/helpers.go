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
	if interval <= 0 {
		interval = 10 * time.Millisecond
	}
	for ctx.Err() == nil {
		if predicate() {
			return nil
		}
		if err := Wait(ctx, interval); err != nil {
			return err
		}
	}
	return ctx.Err()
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
}

type Spy[A, R any] struct {
	mu    sync.Mutex
	next  func(A) R
	calls []Call[A, R]
}

func NewSpy[A, R any](function func(A) R) *Spy[A, R] { return &Spy[A, R]{next: function} }

func (s *Spy[A, R]) Invoke(argument A) R {
	var result R
	if s.next != nil {
		result = s.next(argument)
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	s.calls = append(s.calls, Call[A, R]{argument, result})
	return result
}

func (s *Spy[A, R]) Calls() []Call[A, R] {
	s.mu.Lock()
	defer s.mu.Unlock()
	return append([]Call[A, R](nil), s.calls...)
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
