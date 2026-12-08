package sandbox

import (
	"context"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"reflect"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	dockersandbox "github.com/molecule-dev/molecule/go/bonds/codesandbox/docker"
	"github.com/molecule-dev/molecule/go/bonds/deployrollout/defaultrollout"
	"github.com/molecule-dev/molecule/go/core/codesandbox"
	"github.com/molecule-dev/molecule/go/core/deployrollout"
	"github.com/molecule-dev/molecule/go/internal/uuid"
)

type stubProvider struct {
	codesandbox.Provider
	destroyed string
}

func (p *stubProvider) Name() string { return "fixture" }
func (p *stubProvider) Destroy(_ context.Context, id string) error {
	p.destroyed = id
	return nil
}

type stubSandbox struct {
	codesandbox.Sandbox
	command string
	opts    codesandbox.ExecOptions
	exit    int
}

type transportFunc func(*http.Request) (*http.Response, error)

func (fn transportFunc) RoundTrip(req *http.Request) (*http.Response, error) { return fn(req) }

func (h *stubSandbox) ID() string { return "go-sandbox" }
func (h *stubSandbox) Exec(_ context.Context, cmd string, opts codesandbox.ExecOptions) (codesandbox.ExecResult, error) {
	h.command, h.opts = cmd, opts
	return codesandbox.ExecResult{ExitCode: h.exit, Stderr: "go-guest-private-fixture"}, nil
}

func TestSandboxReadinessFallbackAndRedirectScope(t *testing.T) {
	var fallback, outside atomic.Int32
	foreign := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		outside.Add(1)
		w.WriteHeader(http.StatusOK)
	}))
	defer foreign.Close()
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/legacy/health/ready":
			w.WriteHeader(http.StatusMethodNotAllowed)
		case "/legacy/health":
			fallback.Add(1)
			w.WriteHeader(http.StatusNoContent)
		case "/booting/health/ready":
			w.WriteHeader(http.StatusServiceUnavailable)
		case "/escape/health/ready":
			http.Redirect(w, r, foreign.URL, http.StatusFound)
		default:
			t.Errorf("unexpected readiness path %s", r.URL.Path)
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer server.Close()
	for name, want := range map[string]bool{"legacy": true, "booting": false, "escape": false} {
		ready, err := ProbeReadiness(t.Context(), server.Client(), deployrollout.Instance{UpstreamURL: server.URL + "/" + name + "/"}, time.Second)
		if ready != want || err != nil {
			t.Fatalf("%s readiness=%t err=%v", name, ready, err)
		}
	}
	if fallback.Load() != 1 || outside.Load() != 0 {
		t.Fatalf("legacy fallback or redirect scope was incorrect")
	}
	if _, err := ProbeReadiness(t.Context(), nil, deployrollout.Instance{UpstreamURL: "https://user:fixture@example.test"}, time.Second); !errors.Is(err, deployrollout.ErrInput) {
		t.Fatalf("accepted credentials in probe URL: %v", err)
	}
}

func TestSandboxAdapterOperations(t *testing.T) {
	ctx := t.Context()
	bond := &stubProvider{}
	handle := &stubSandbox{}
	var calls []string
	opts := Options{
		Provider: bond, Launch: func(_ context.Context, index int) (codesandbox.Sandbox, string, error) {
			if index != 1 {
				t.Fatalf("launch index %d", index)
			}
			return handle, "http://localhost:8080", nil
		},
		ReadinessTimeout: 25 * time.Millisecond, ReadinessPoll: time.Millisecond,
		ReadinessProbe: func(_ context.Context, current Instance) (bool, error) {
			if current.Sandbox != handle {
				t.Fatal("missing sandbox handle")
			}
			calls = append(calls, "probe")
			return len(calls) > 1, nil
		},
		Join: func(_ context.Context, current Instance) error {
			if current.Sandbox != handle {
				t.Fatal("missing handle at join")
			}
			calls = append(calls, "join")
			return nil
		},
		Leave: func(_ context.Context, _ Instance) error {
			calls = append(calls, "leave")
			return nil
		},
		DrainCommand: func(d time.Duration) string {
			if d != time.Second {
				t.Fatalf("drain budget %s", d)
			}
			return "go-drain"
		},
	}
	provider, err := New(opts)
	if err != nil || provider.Name() != "sandbox:fixture" {
		t.Fatalf("provider setup: %v", err)
	}
	if _, wrapped := provider.(deployrollout.Lister); wrapped {
		t.Fatal("provider advertised a missing listing callback")
	}
	current, err := provider.Create(ctx, 1)
	if err != nil || current.ID != handle.ID() {
		t.Fatalf("launch: %+v %v", current, err)
	}
	ready, err := provider.WaitReady(ctx, current, 0)
	if err != nil || !ready {
		t.Fatalf("poll readiness: %t %v", ready, err)
	}
	handle.exit = 2
	if err := provider.Drain(ctx, current, time.Second); err == nil || strings.Contains(err.Error(), "go-guest-private-fixture") {
		t.Fatalf("drain failure leaked guest output: %v", err)
	}
	if handle.command != "go-drain" || handle.opts.Timeout != 16*time.Second {
		t.Fatalf("incorrect drain command or budget: %v", handle.opts)
	}
	for _, operation := range []func(context.Context, deployrollout.Instance) error{provider.Join, provider.Leave, provider.Destroy} {
		if err := operation(ctx, current); err != nil {
			t.Fatal(err)
		}
	}
	if !reflect.DeepEqual(calls, []string{"probe", "probe", "join", "leave"}) || bond.destroyed != handle.ID() {
		t.Fatalf("callback order %v", calls)
	}
	opts.List = func(context.Context) ([]Instance, error) {
		return []Instance{{Instance: current, Sandbox: handle}}, nil
	}
	listable, err := New(opts)
	if err != nil {
		t.Fatal(err)
	}
	all, err := listable.(deployrollout.Lister).List(ctx)
	if err != nil || !reflect.DeepEqual(all, []deployrollout.Instance{current}) {
		t.Fatalf("listing: %+v %v", all, err)
	}
}

func TestLiveDockerSandboxRollingDeployment(t *testing.T) {
	if os.Getenv("MOLECULE_TEST_DOCKER_ROLLOUT") != "1" {
		t.Skip("requires a local Docker Engine with alpine:3.22")
	}
	scope := "go-rollout-" + uuid.New()[:12]
	backing, err := dockersandbox.New(dockersandbox.Config{Scope: scope, BaseImage: "alpine:3.22"})
	if err != nil {
		t.Fatal(err)
	}
	ctx := t.Context()
	guests := make(map[string]codesandbox.Sandbox)
	var probeFailure error
	// Send HTTP through each guest's own loopback using the Engine's scoped Exec.
	// The real guest listener runs with its network disabled and publishes no host ports.
	client := &http.Client{Transport: transportFunc(func(req *http.Request) (*http.Response, error) {
		handle := guests[req.URL.Hostname()]
		if handle == nil || req.Method != http.MethodGet || req.URL.Path != "/health/ready" {
			return nil, errors.New("unexpected sandbox health target")
		}
		const command = "wget -Y off -q -O - http://127.0.0.1:8080/health/ready"
		result, err := handle.Exec(req.Context(), command, codesandbox.ExecOptions{Timeout: 2 * time.Second})
		if err != nil {
			if req.Context().Err() == nil || probeFailure == nil {
				probeFailure = err
			}
			return nil, err
		}
		if result.ExitCode != 0 || result.Stdout != "go-sandbox-ready" {
			probeFailure = errors.New("guest health HTTP request failed")
			return nil, probeFailure
		}
		return &http.Response{StatusCode: http.StatusOK, Body: io.NopCloser(strings.NewReader(result.Stdout)), Request: req}, nil
	})}
	launch := func(ctx context.Context, _ int) (codesandbox.Sandbox, string, error) {
		handle, err := backing.Create(ctx, codesandbox.Create{ProjectID: scope, Ephemeral: true})
		if err != nil {
			return nil, "", err
		}
		t.Cleanup(func() {
			cleanup, cancel := context.WithTimeout(context.Background(), 10*time.Second)
			defer cancel()
			if err := backing.Destroy(cleanup, handle.ID()); err != nil {
				t.Errorf("remove disposable sandbox: %v", err)
			}
		})
		const page = "HTTP/1.1 200 OK\r\nContent-Length: 16\r\nConnection: close\r\n\r\ngo-sandbox-ready"
		if err := handle.WriteFile(ctx, "go-health", []byte(page)); err != nil {
			return handle, "", err
		}
		result, err := handle.Exec(ctx, "nohup /bin/sh -c 'while :; do nc -l -p 8080 </workspace/go-health > /dev/null; done' </dev/null >/workspace/go-health.log 2>&1 &", codesandbox.ExecOptions{})
		if err != nil {
			return handle, "", err
		}
		if result.ExitCode != 0 {
			return handle, "", errors.New("start disposable guest health endpoint")
		}
		host := "go-" + handle.ID()[:24] + ".invalid"
		guests[host] = handle
		return handle, "http://" + host, nil
	}
	var joined bool
	provider, err := New(Options{
		Provider: backing, Launch: launch, ReadinessPoll: 30 * time.Millisecond, HTTPClient: client,
		Join: func(context.Context, Instance) error { joined = true; return nil },
		Leave: func(context.Context, Instance) error {
			if !joined {
				t.Error("removed the old copy before joining the new copy")
			}
			return nil
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	old, err := provider.Create(ctx, 0)
	if err != nil {
		t.Fatal(err)
	}
	if ready, err := provider.WaitReady(ctx, old, 6*time.Second); !ready || err != nil {
		t.Fatalf("primary sandbox HTTP readiness: %t %v (last probe: %v)", ready, err, probeFailure)
	}
	out, err := (defaultrollout.Provider{}).Run(ctx, deployrollout.Options{
		Provider: provider, Current: []deployrollout.Instance{old},
		Policy: deployrollout.Policy{Replicas: 2, ReadinessTimeout: 6 * time.Second, Drain: new(time.Duration)},
	})
	if err != nil || len(out.Retired) != 1 || len(out.Upstreams) != 1 || !joined {
		t.Fatalf("Docker sandbox rollout: %+v %v", out, err)
	}
	if _, err := backing.Get(ctx, old.ID); !errors.Is(err, codesandbox.ErrNotFound) {
		t.Fatalf("retired sandbox still present: %v", err)
	}
	if ready, err := provider.IsServing(ctx, out.Upstreams[0]); !ready || err != nil {
		t.Fatalf("replacement is not serving: %t %v", ready, err)
	}
}
