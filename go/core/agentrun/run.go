// Package agentrun defines the lifetime of an isolated coding-agent run.
package agentrun

import (
	"context"
	"errors"
	"net/url"
	"strings"
	"time"

	"github.com/molecule-dev/molecule/go/infrastructure/bond"
)

const Category = "agent-runtime"
const DefaultTimeout = 10 * time.Minute

var (
	ErrNoProvider = errors.New("agent run: configure an agent runtime provider")
	ErrSpec       = errors.New("agent run: invalid task specification")
)

// Spec contains task material. Credentials are supplied separately in Options.
type Spec struct {
	RepoURL      string   `json:"repoUrl"`
	BaseBranch   string   `json:"baseBranch,omitempty"`
	Instructions string   `json:"instructions"`
	TimeoutMs    int64    `json:"timeoutMs,omitempty"`
	AllowedHosts []string `json:"allowedHosts,omitempty"`
	Model        string   `json:"model,omitempty"`
}

// Timeout supplies a whole-run wall-clock budget.
func (s Spec) Timeout(fallback time.Duration) (time.Duration, error) {
	const maxTimeoutMs = int64(1<<63-1) / int64(time.Millisecond)
	if s.TimeoutMs < 0 || s.TimeoutMs > maxTimeoutMs || fallback < 0 {
		return 0, ErrSpec
	}
	if s.TimeoutMs != 0 {
		return time.Duration(s.TimeoutMs) * time.Millisecond, nil
	}
	if fallback != 0 {
		return fallback, nil
	}
	return DefaultTimeout, nil
}

func (s Spec) Validate() error {
	remote, err := url.Parse(s.RepoURL)
	if err != nil || remote.Scheme != "https" || remote.Hostname() == "" || remote.Path == "" || remote.User != nil ||
		remote.RawQuery != "" || remote.ForceQuery || remote.Fragment != "" || strings.TrimSpace(s.Instructions) == "" ||
		strings.HasPrefix(s.BaseBranch, "-") || strings.ContainsAny(s.BaseBranch, " \t\r\n\x00") {
		return ErrSpec
	}
	_, err = s.Timeout(0)
	return err
}

// Options carries ephemeral secrets and an optional log sink. Runtimes redact
// credentials before invoking OnLog. Cancellation is passed separately.
type Options struct {
	Env   map[string]string `json:"-"`
	OnLog func(line string) `json:"-"`
}

func (Options) String() string     { return "agent run options" }
func (o Options) GoString() string { return o.String() }

type ExitStatus string

const (
	Completed ExitStatus = "completed"
	Failed    ExitStatus = "failed"
	Cancelled ExitStatus = "cancelled"
	TimedOut  ExitStatus = "timeout"
)

type Usage struct {
	InputTokens         int64 `json:"inputTokens"`
	OutputTokens        int64 `json:"outputTokens"`
	CacheReadTokens     int64 `json:"cacheReadTokens,omitempty"`
	CacheCreationTokens int64 `json:"cacheCreationTokens,omitempty"`
}

type Artifact struct {
	ExitStatus ExitStatus `json:"exitStatus"`
	Patch      string     `json:"patch"`
	Logs       string     `json:"logs"`
	Usage      *Usage     `json:"usage,omitempty"`
	SandboxID  string     `json:"sandboxId,omitempty"`
	ComputeMs  int64      `json:"computeMs,omitempty"`
}

type Config struct {
	TimeoutMs int64 `json:"timeoutMs,omitempty"`
}

// Provider owns an ephemeral workspace and removes it before returning.
type Provider interface {
	Name() string
	Run(context.Context, Spec, Options) (Artifact, error)
}

func SetProvider(registry *bond.Registry, provider Provider) error {
	return bond.Replace(registry, Category, provider)
}

func GetProvider(registry *bond.Registry) (Provider, bool) {
	if registry == nil {
		return nil, false
	}
	return bond.Get[Provider](registry, Category)
}

func HasProvider(registry *bond.Registry) bool {
	_, found := GetProvider(registry)
	return found
}

func RequireProvider(registry *bond.Registry) (Provider, error) {
	if provider, found := GetProvider(registry); found {
		return provider, nil
	}
	return nil, ErrNoProvider
}
