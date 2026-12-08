// Package codesandbox defines scoped compute sandboxes and their capabilities.
package codesandbox

import (
	"context"
	"errors"
	"time"

	"github.com/molecule-dev/molecule/go/infrastructure/bond"
)

const Category = "codeSandbox"

var (
	ErrNoProvider   = errors.New("code sandbox: no provider registered")
	ErrInput        = errors.New("code sandbox: invalid input")
	ErrNotFound     = errors.New("code sandbox: sandbox not found")
	ErrFileNotFound = errors.New("code sandbox: path not found")
	ErrUnsupported  = errors.New("code sandbox: operation is unavailable")
	ErrUpstream     = errors.New("code sandbox: upstream request failed")
	ErrOutput       = errors.New("code sandbox: incomplete or oversized output")
)

type Status string

const (
	Running  Status = "running"
	Sleeping Status = "sleeping"
)

type Create struct {
	ProjectID       string
	Template        string
	Env             map[string]string
	Labels          map[string]string
	VolumeName      string
	VolumeMountPath string
	Lifetime        time.Duration
	Ephemeral       bool
}

type Query struct {
	ProjectID string
	Status    Status
}

type Descriptor struct {
	ID         string
	ProjectID  string
	Status     Status
	Labels     map[string]string
	StartedAt  time.Time
	EndsAt     time.Time
	Template   string
	VolumeName string
}

type ExecOptions struct {
	Directory   string
	Environment map[string]string
	Timeout     time.Duration
}

type ExecResult struct {
	Stdout, Stderr string
	ExitCode       int
}

type DirEntry struct {
	Name      string
	Directory bool
	Size      int64
}

// Provider's listing and description operations leave the remote deadline and state unchanged.
type Provider interface {
	Name() string
	Create(context.Context, Create) (Sandbox, error)
	Get(context.Context, string) (Sandbox, error)
	Describe(context.Context, string) (Descriptor, error)
	List(context.Context, Query) ([]Descriptor, error)
	Destroy(context.Context, string) error
}

type Sandbox interface {
	ID() string
	PreviewURL(port int) (string, error)
	Sleep(context.Context) error
	Wake(context.Context) error
	KeepAlive(context.Context, time.Duration) error
	Exec(context.Context, string, ExecOptions) (ExecResult, error)
	ReadFile(context.Context, string) ([]byte, error)
	WriteFile(context.Context, string, []byte) error
	ReadDir(context.Context, string) ([]DirEntry, error)
	DeleteFile(context.Context, string) error
}

// RestrictedNetwork is implemented only by sandboxes with provider-enforced
// outbound rules that can be checked from inside the guest before a credential
// is delivered. A caller should treat either method returning an error as a
// failed restriction.
type RestrictedNetwork interface {
	Sandbox
	RestrictNetwork(context.Context, []string) error
	VerifyNetwork(context.Context, string) error
}

func SetProvider(registry *bond.Registry, name string, provider Provider) error {
	if name == "" {
		return bond.Replace(registry, Category, provider)
	}
	return bond.ReplaceNamed(registry, Category, name, provider)
}

func GetProvider(registry *bond.Registry, name string) (Provider, bool) {
	if registry == nil {
		return nil, false
	}
	if name == "" {
		return bond.Get[Provider](registry, Category)
	}
	return bond.GetNamed[Provider](registry, Category, name)
}

func HasProvider(registry *bond.Registry, name string) bool {
	_, exists := GetProvider(registry, name)
	return exists
}

func RequireProvider(registry *bond.Registry, name string) (Provider, error) {
	if provider, exists := GetProvider(registry, name); exists {
		return provider, nil
	}
	return nil, ErrNoProvider
}
