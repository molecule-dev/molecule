// Package testkit provides isolated fixtures and fake Molecule providers for Go tests.
package testkit

import (
	"context"
	"slices"
	"sync"
	"time"

	cachememory "github.com/molecule-dev/molecule/go/bonds/cache/memory"
	"github.com/molecule-dev/molecule/go/bonds/emails/capture"
	queuememory "github.com/molecule-dev/molecule/go/bonds/queue/memory"
	"github.com/molecule-dev/molecule/go/core/emails"
	"github.com/molecule-dev/molecule/go/core/logger"
)

func NewCache() (*cachememory.Provider, error) { return cachememory.New(cachememory.Config{}) }
func NewQueue() (*queuememory.Provider, error) { return queuememory.New(queuememory.Config{}) }

// Email records delivery attempts locally and can fail a single send.
type Email struct {
	mu        sync.Mutex
	capture   capture.Provider
	nextError error
}

var _ emails.Transport = (*Email)(nil)

func (e *Email) SendMail(ctx context.Context, message emails.Message) (emails.Result, error) {
	if err := ctx.Err(); err != nil {
		return emails.Result{}, err
	}
	e.mu.Lock()
	defer e.mu.Unlock()
	if e.nextError != nil {
		err := e.nextError
		e.nextError = nil
		return emails.Result{}, err
	}
	result, err := e.capture.SendMail(ctx, message)
	if err == nil {
		result.Accepted = make([]string, len(message.To))
		for i, recipient := range message.To {
			result.Accepted[i] = recipient.Address
		}
		result.MessageID = "go-mock-" + result.MessageID
		result.Response = "OK"
	}
	return result, err
}

func (e *Email) FailNext(err error) {
	e.mu.Lock()
	defer e.mu.Unlock()
	e.nextError = err
}

func (e *Email) Messages() []emails.Message { return e.capture.Messages() }

func (e *Email) Reset() {
	e.mu.Lock()
	defer e.mu.Unlock()
	e.nextError = nil
	e.capture.Clear()
}

type LogEntry struct {
	Level     logger.Level
	Message   string
	Fields    []logger.Field
	Timestamp time.Time
}

type Logger struct {
	mu      sync.Mutex
	entries []LogEntry
}

var _ logger.Logger = (*Logger)(nil)

func (l *Logger) Log(_ context.Context, level logger.Level, message string, fields ...logger.Field) {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.entries = append(l.entries, LogEntry{level, message, slices.Clone(fields), time.Now()})
}

func (l *Logger) Entries() []LogEntry {
	l.mu.Lock()
	defer l.mu.Unlock()
	entries := slices.Clone(l.entries)
	for i := range entries {
		entries[i].Fields = slices.Clone(entries[i].Fields)
	}
	return entries
}

func (l *Logger) ByLevel(level logger.Level) []LogEntry {
	return slices.DeleteFunc(l.Entries(), func(entry LogEntry) bool { return entry.Level != level })
}

// SetLevel satisfies the configurable logger contract. This recorder captures every level.
func (*Logger) SetLevel(logger.Level) {}

func (*Logger) GetLevel() logger.Level { return logger.Trace }

func (l *Logger) Reset() {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.entries = nil
}
