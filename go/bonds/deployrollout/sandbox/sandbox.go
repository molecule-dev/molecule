// Package sandbox adapts a code-sandbox provider to a rolling deployment.
package sandbox

import (
	"context"
	"fmt"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/molecule-dev/molecule/go/core/codesandbox"
	"github.com/molecule-dev/molecule/go/core/deployrollout"
)

const (
	DefaultReadinessTimeout = 120 * time.Second
	DefaultReadinessPoll    = 2 * time.Second
	DefaultProbeTimeout     = 5 * time.Second
)

type Instance struct {
	deployrollout.Instance
	Sandbox codesandbox.Sandbox
}

type Options struct {
	Provider         codesandbox.Provider
	Launch           func(context.Context, int) (codesandbox.Sandbox, string, error)
	List             func(context.Context) ([]Instance, error)
	WaitReady        func(context.Context, Instance) (bool, error)
	ReadinessProbe   func(context.Context, Instance) (bool, error)
	ReadinessTimeout time.Duration
	ReadinessPoll    time.Duration
	ProbeTimeout     time.Duration
	HTTPClient       *http.Client
	Join             func(context.Context, Instance) error
	Leave            func(context.Context, Instance) error
	DrainCommand     func(time.Duration) string
}

type Provider interface {
	deployrollout.ReplacementProvider
	deployrollout.ServingProbe
	Name() string
}

type replacement struct {
	opts    Options
	mu      sync.RWMutex
	handles map[string]codesandbox.Sandbox
}

// The coordinator uses the Lister capability to resume completed rollouts.
type enumerable struct {
	*replacement
}

var _ deployrollout.Lister = (*enumerable)(nil)

func New(opts Options) (Provider, error) {
	if opts.Provider == nil || opts.Launch == nil || opts.ReadinessTimeout < 0 || opts.ReadinessPoll < 0 || opts.ProbeTimeout < 0 {
		return nil, deployrollout.ErrInput
	}
	if opts.ReadinessTimeout == 0 {
		opts.ReadinessTimeout = DefaultReadinessTimeout
	}
	if opts.ReadinessPoll == 0 {
		opts.ReadinessPoll = DefaultReadinessPoll
	}
	if opts.ProbeTimeout == 0 {
		opts.ProbeTimeout = DefaultProbeTimeout
	}
	if opts.DrainCommand == nil {
		opts.DrainCommand = SigtermNodeProcessesCommand
	}
	provider := &replacement{opts: opts, handles: make(map[string]codesandbox.Sandbox)}
	if opts.List != nil {
		return &enumerable{replacement: provider}, nil
	}
	return provider, nil
}

func (p *replacement) Name() string { return "sandbox:" + p.opts.Provider.Name() }

func (p *replacement) instance(instance deployrollout.Instance) Instance {
	p.mu.RLock()
	defer p.mu.RUnlock()
	return Instance{Instance: instance, Sandbox: p.handles[instance.ID]}
}

func (p *replacement) Create(ctx context.Context, index int) (deployrollout.Instance, error) {
	if index < 0 {
		return deployrollout.Instance{}, deployrollout.ErrInput
	}
	handle, upstream, launchErr := p.opts.Launch(ctx, index)
	if handle == nil {
		if launchErr != nil {
			return deployrollout.Instance{}, launchErr
		}
		return deployrollout.Instance{}, fmt.Errorf("%w: launch returned no sandbox", deployrollout.ErrInput)
	}
	instance := deployrollout.Instance{ID: handle.ID(), UpstreamURL: upstream}
	if strings.TrimSpace(instance.ID) == "" {
		return deployrollout.Instance{}, fmt.Errorf("%w: launch returned an empty sandbox ID", deployrollout.ErrInput)
	}
	p.mu.Lock()
	p.handles[instance.ID] = handle
	p.mu.Unlock()
	if launchErr != nil {
		return instance, launchErr
	}
	if _, err := upstreamURL(upstream); err != nil {
		return instance, err
	}
	return instance, nil
}

func (p *enumerable) List(ctx context.Context) ([]deployrollout.Instance, error) {
	current, err := p.opts.List(ctx)
	if err != nil {
		return nil, err
	}
	listed := make([]deployrollout.Instance, 0, len(current))
	for _, item := range current {
		if item.Sandbox != nil && item.Sandbox.ID() != item.ID {
			return nil, fmt.Errorf("%w: listed handle belongs to another sandbox", deployrollout.ErrInput)
		}
		listed = append(listed, item.Instance)
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	for _, item := range current {
		if item.Sandbox != nil {
			p.handles[item.ID] = item.Sandbox
		}
	}
	return listed, nil
}

func upstreamURL(raw string) (*url.URL, error) {
	parsed, err := url.Parse(raw)
	if err != nil || parsed.Hostname() == "" || (parsed.Scheme != "https" && parsed.Scheme != "http") ||
		parsed.User != nil || parsed.RawQuery != "" || parsed.ForceQuery || parsed.Fragment != "" || parsed.Opaque != "" {
		return nil, fmt.Errorf("%w: invalid sandbox upstream URL", deployrollout.ErrInput)
	}
	return parsed, nil
}

// ProbeReadiness checks the lifecycle endpoint or the health endpoint used by older apps.
func ProbeReadiness(ctx context.Context, client *http.Client, instance deployrollout.Instance, timeout time.Duration) (bool, error) {
	if instance.UpstreamURL == "" {
		return false, nil
	}
	parsed, err := upstreamURL(instance.UpstreamURL)
	if err != nil {
		return false, err
	}
	if timeout <= 0 {
		timeout = DefaultProbeTimeout
	}
	checks := http.Client{}
	if client != nil {
		checks = *client
	}
	redirect := checks.CheckRedirect
	checks.CheckRedirect = func(req *http.Request, via []*http.Request) error {
		if req.URL.Scheme != parsed.Scheme || req.URL.Host != parsed.Host || req.URL.User != nil || len(via) >= 10 {
			return http.ErrUseLastResponse
		}
		if redirect != nil {
			return redirect(req, via)
		}
		return nil
	}
	base := strings.TrimRight(parsed.String(), "/")
	for _, path := range []string{"/health/ready", "/health"} {
		request, cancel := context.WithTimeout(ctx, timeout)
		req, err := http.NewRequestWithContext(request, http.MethodGet, base+path, nil)
		if err != nil {
			cancel()
			return false, err
		}
		response, err := checks.Do(req)
		if err != nil {
			cancel()
			return false, ctx.Err()
		}
		_ = response.Body.Close()
		cancel()
		status := response.StatusCode
		if status >= http.StatusOK && status < http.StatusMultipleChoices {
			return true, nil
		}
		if status != http.StatusNotFound && status != http.StatusMethodNotAllowed {
			break
		}
	}
	return false, nil
}

func (p *replacement) IsServing(ctx context.Context, instance deployrollout.Instance) (bool, error) {
	if p.opts.ReadinessProbe != nil {
		return p.opts.ReadinessProbe(ctx, p.instance(instance))
	}
	return ProbeReadiness(ctx, p.opts.HTTPClient, instance, p.opts.ProbeTimeout)
}

func (p *replacement) WaitReady(ctx context.Context, instance deployrollout.Instance, budget time.Duration) (bool, error) {
	if budget < 0 {
		return false, deployrollout.ErrInput
	}
	if budget == 0 {
		budget = p.opts.ReadinessTimeout
	}
	wait, cancel := context.WithTimeout(ctx, budget)
	defer cancel()
	if p.opts.WaitReady != nil {
		return p.opts.WaitReady(wait, p.instance(instance))
	}
	timer := time.NewTicker(p.opts.ReadinessPoll)
	defer timer.Stop()
	for {
		if ready, err := p.IsServing(wait, instance); ready || err != nil && wait.Err() == nil {
			return ready, err
		}
		select {
		case <-wait.Done():
			return false, ctx.Err()
		case <-timer.C:
		}
	}
}

func (p *replacement) Join(ctx context.Context, instance deployrollout.Instance) error {
	if p.opts.Join != nil {
		return p.opts.Join(ctx, p.instance(instance))
	}
	return nil
}

func (p *replacement) Leave(ctx context.Context, instance deployrollout.Instance) error {
	if p.opts.Leave != nil {
		return p.opts.Leave(ctx, p.instance(instance))
	}
	return nil
}

func (p *replacement) Drain(ctx context.Context, instance deployrollout.Instance, budget time.Duration) error {
	if budget < 0 || budget > time.Duration(1<<63-1)-15*time.Second {
		return deployrollout.ErrInput
	}
	handle := p.instance(instance).Sandbox
	if handle == nil || budget == 0 {
		return nil
	}
	request, cancel := context.WithTimeout(ctx, budget+15*time.Second)
	defer cancel()
	command := p.opts.DrainCommand(budget)
	if strings.TrimSpace(command) == "" {
		return deployrollout.ErrInput
	}
	result, err := handle.Exec(request, command, codesandbox.ExecOptions{Timeout: budget + 15*time.Second})
	if err != nil {
		return err
	}
	if result.ExitCode != 0 {
		return fmt.Errorf("sandbox drain exited with status %d", result.ExitCode)
	}
	return nil
}

func (p *replacement) Destroy(ctx context.Context, instance deployrollout.Instance) error {
	if strings.TrimSpace(instance.ID) == "" {
		return deployrollout.ErrInput
	}
	if err := p.opts.Provider.Destroy(ctx, instance.ID); err != nil {
		return err
	}
	p.mu.Lock()
	delete(p.handles, instance.ID)
	p.mu.Unlock()
	return nil
}

// SigtermNodeProcessesCommand drains Node processes in the managed sandbox.
func SigtermNodeProcessesCommand(budget time.Duration) string {
	seconds := max(1, int64(budget/time.Second))
	if budget > time.Second && budget%time.Second != 0 {
		seconds++
	}
	return `running_nodes() {
  for p in /proc/[0-9]*; do
    name=$(cat "$p/comm" 2>/dev/null) || continue
    case "$name" in node|nodejs) printf '%s\n' "${p#/proc/}" ;; esac
  done
}
for pid in $(running_nodes); do
  kill -TERM "$pid" 2>/dev/null || true
done
end=$(( $(date +%s) + ` + strconv.FormatInt(seconds, 10) + ` ))
while [ "$(date +%s)" -lt "$end" ]; do
  [ -z "$(running_nodes)" ] && break
  sleep 1
done
exit 0`
}
