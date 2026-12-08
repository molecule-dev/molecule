package opencompat

import (
	"context"
	"sync"
	"time"
	"unicode/utf8"

	"github.com/molecule-dev/molecule/go/core/ai"
)

// StreamTimeouts bounds time to first content and idle time after content.
// Zero disables that individual watchdog.
type StreamTimeouts struct {
	FirstContent  time.Duration
	BetweenChunks time.Duration
}

type streamWatch struct {
	mu              sync.Mutex
	bounds          StreamTimeouts
	cancel          context.CancelCauseFunc
	timer           *time.Timer
	deadline        time.Time
	event           ai.StreamStallEvent
	stalled         *ai.StreamStallEvent
	paused, stopped bool
}

func newStreamWatch(bounds StreamTimeouts, cancel context.CancelCauseFunc, event ai.StreamStallEvent) *streamWatch {
	watch := &streamWatch{bounds: bounds, cancel: cancel, event: event}
	watch.timer = time.AfterFunc(time.Hour, watch.expire)
	watch.timer.Stop()
	if bounds.FirstContent != 0 {
		watch.deadline = time.Now().Add(bounds.FirstContent)
		watch.timer.Reset(bounds.FirstContent)
	}
	return watch
}

func (w *streamWatch) expire() {
	w.mu.Lock()
	if w.stopped || w.paused || w.deadline.IsZero() {
		w.mu.Unlock()
		return
	}
	if remaining := time.Until(w.deadline); remaining > 0 {
		w.timer.Reset(remaining)
		w.mu.Unlock()
		return
	}
	w.stopped = true
	delay := w.bounds.BetweenChunks
	if w.event.Phase == ai.BeforeContent {
		delay = w.bounds.FirstContent
	}
	w.event.StallMS = delay.Milliseconds()
	w.stalled = &w.event
	w.mu.Unlock()
	w.cancel(ai.ErrStreamStalled)
}

func (w *streamWatch) deliver(event ai.Event, emit ai.Emit) error {
	w.mu.Lock()
	if w.stopped {
		w.mu.Unlock()
		return ai.ErrStreamStalled
	}
	if !w.deadline.IsZero() && time.Until(w.deadline) <= 0 {
		w.mu.Unlock()
		w.expire()
		return ai.ErrStreamStalled
	}
	w.observe(event)
	w.paused = true
	w.timer.Stop()
	start := time.Now()
	w.mu.Unlock()

	err := emit(event)

	w.mu.Lock()
	defer w.mu.Unlock()
	w.paused = false
	if err != nil || event.Type == "done" {
		w.stopped = true
		return err
	}
	if w.event.Phase == ai.AfterContent {
		if w.bounds.BetweenChunks != 0 {
			w.deadline = time.Now().Add(w.bounds.BetweenChunks)
			w.timer.Reset(w.bounds.BetweenChunks)
		} else {
			w.deadline = time.Time{}
		}
	} else if !w.deadline.IsZero() {
		// Time spent emitting to a slow caller is local backpressure.
		w.deadline = w.deadline.Add(time.Since(start))
		w.timer.Reset(time.Until(w.deadline))
	}
	return nil
}

func (w *streamWatch) observe(event ai.Event) {
	switch event.Type {
	case "keep_alive":
		w.event.KeepAlives++
	case "text", "thinking":
		if event.Content != "" {
			w.event.Phase = ai.AfterContent
			w.event.StreamedChars += utf8.RuneCountInString(event.Content)
		}
	case "tool_use_start", "tool_use":
		w.event.Phase = ai.AfterContent
	case "tool_input_delta":
		if event.Chars > 0 {
			w.event.Phase = ai.AfterContent
			w.event.StreamedChars += event.Chars
		}
	}
}

func (w *streamWatch) finish() *ai.StreamStallEvent {
	w.mu.Lock()
	defer w.mu.Unlock()
	w.stopped = true
	w.timer.Stop()
	return w.stalled
}
