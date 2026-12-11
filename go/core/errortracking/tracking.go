// Package errortracking defines normalized, application-scoped error reports.
package errortracking

import (
	"context"

	"github.com/molecule-dev/molecule/go/infrastructure/bond"
)

const Category = "error-tracking"

type Level string

const (
	Fatal   Level = "fatal"
	Error   Level = "error"
	Warning Level = "warning"
	Info    Level = "info"
	Debug   Level = "debug"
)

type User struct {
	ID        string `json:"id,omitempty"`
	Email     string `json:"email,omitempty"`
	Username  string `json:"username,omitempty"`
	IPAddress string `json:"ipAddress,omitempty"`
}

type Request struct {
	Method  string              `json:"method,omitempty"`
	URL     string              `json:"url,omitempty"`
	Headers map[string][]string `json:"headers,omitempty"`
	Query   map[string]any      `json:"query,omitempty"`
}

type Context struct {
	Tags    map[string]any `json:"tags,omitempty"`
	User    *User          `json:"user,omitempty"`
	Extra   map[string]any `json:"extra,omitempty"`
	Request *Request       `json:"request,omitempty"`
}

type Provider interface {
	CaptureException(context.Context, any, Context) string
	CaptureMessage(context.Context, string, Level, Context) string
}

type UserSetter interface{ SetUser(*User) }
type Flusher interface{ Flush(context.Context) bool }

func SetProvider(registry *bond.Registry, provider Provider) error {
	return bond.Replace(registry, Category, provider)
}

func GetProvider(registry *bond.Registry) (Provider, bool) {
	return bond.Get[Provider](registry, Category)
}

// Tracker contains a provider failure so error reporting cannot change the
// outcome of the application operation being reported.
type Tracker struct{ Provider Provider }

func (t Tracker) CaptureException(ctx context.Context, err any, metadata Context) (id string) {
	if t.Provider != nil {
		defer func() { _ = recover() }()
		return t.Provider.CaptureException(ctx, err, metadata)
	}
	return ""
}

func (t Tracker) CaptureMessage(ctx context.Context, message string, level Level, metadata Context) (id string) {
	if t.Provider != nil {
		defer func() { _ = recover() }()
		return t.Provider.CaptureMessage(ctx, message, level, metadata)
	}
	return ""
}

func (t Tracker) SetUser(user *User) {
	if setter, ok := t.Provider.(UserSetter); ok {
		defer func() { _ = recover() }()
		setter.SetUser(user)
	}
}

func (t Tracker) Flush(ctx context.Context) (flushed bool) {
	if flusher, ok := t.Provider.(Flusher); ok {
		defer func() { _ = recover() }()
		return flusher.Flush(ctx)
	}
	return true
}
