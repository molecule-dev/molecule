package nethttp_test

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"os/exec"
	"runtime"
	"slices"
	"strings"
	"sync/atomic"
	"syscall"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/processlifecycle/nethttp"
	"github.com/molecule-dev/molecule/go/core/processlifecycle"
	"github.com/molecule-dev/molecule/go/infrastructure/bond"
)

func TestProcessLifecycleChecksAndWaiters(t *testing.T) {
	ctx := t.Context()
	var registry bond.Registry
	if _, err := processlifecycle.GetProvider(&registry); !errors.Is(err, processlifecycle.ErrUnbonded) {
		t.Fatalf("unbonded provider error = %v", err)
	}
	p, err := nethttp.New(nethttp.Config{})
	if err != nil {
		t.Fatal(err)
	}
	if err := processlifecycle.SetProvider(&registry, p); err != nil || !processlifecycle.HasProvider(&registry) {
		t.Fatalf("bind process lifecycle: %v", err)
	}
	if r := p.IsReady(ctx); r.Ready || r.State != processlifecycle.Starting || r.Warm {
		t.Fatalf("initial readiness = %+v", r)
	}
	if _, err := p.RegisterWarmupStep(processlifecycle.WarmupStep{Name: "timeout", Timeout: 10 * time.Millisecond,
		Run: func(ctx context.Context) error { <-ctx.Done(); return ctx.Err() }}); err != nil {
		t.Fatal(err)
	}
	critical, healthy := false, atomic.Bool{}
	remove, err := p.RegisterReadinessCheck(processlifecycle.Check{Name: "database", Run: func(context.Context) processlifecycle.CheckResult {
		return processlifecycle.CheckResult{OK: healthy.Load()}
	}})
	if err != nil {
		t.Fatal(err)
	}
	optional, err := p.RegisterReadinessCheck(processlifecycle.Check{Name: "optional", Critical: &critical, Run: func(context.Context) processlifecycle.CheckResult {
		panic("go-private-fixture")
	}})
	if err != nil {
		t.Fatal(err)
	}
	defer optional()
	p.MarkReady()
	if warm, err := p.RunWarmup(ctx); err != nil || warm.OK || !p.IsWarm() || len(warm.Steps) != 1 || !warm.Steps[0].TimedOut {
		t.Fatalf("bounded warm-up = %+v, %v", warm, err)
	}
	if r := p.IsReady(ctx); r.Ready || len(r.Checks) != 2 || r.Checks[1].Critical || strings.Contains(r.Checks[1].Detail, "go-private-fixture") {
		t.Fatalf("failed critical or optional readiness check = %+v", r)
	}
	healthy.Store(true)
	if p.IsReady(ctx).Ready || !p.IsReady(ctx).Ready {
		t.Fatal("readiness did not wait for two consecutive passing probes")
	}
	if _, err := p.RegisterReadinessCheck(processlifecycle.Check{Name: "database", Run: func(context.Context) processlifecycle.CheckResult {
		return processlifecycle.CheckResult{OK: false}
	}}); err != nil {
		t.Fatal(err)
	}
	remove()
	if r := p.IsReady(ctx); r.Ready || len(r.Checks) != 2 {
		t.Fatalf("stale remover cancelled a replacement probe: %+v", r)
	}
	first, second := p.BeginRequest(), p.BeginRequest()
	first()
	first()
	short, cancel := context.WithTimeout(ctx, 10*time.Millisecond)
	defer cancel()
	if p.WaitForRequestsToDrain(short) || p.InFlightRequests() != 1 {
		t.Fatal("request release did not remain idempotent")
	}
	second()
	if !p.WaitForRequestsToDrain(ctx) {
		t.Fatal("the idle waiter was not released")
	}
}

func TestProcessLifecycleDeferredBindings(t *testing.T) {
	ctx := t.Context()
	var registry bond.Registry
	bindings := processlifecycle.NewBindings(&registry)
	check := func(context.Context) processlifecycle.CheckResult { return processlifecycle.CheckResult{OK: true} }
	remove, err := bindings.RegisterReadinessCheck(processlifecycle.Check{Name: "database", Run: check})
	if err != nil {
		t.Fatal(err)
	}
	unregister, err := bindings.RegisterReadinessCheck(processlifecycle.Check{Name: "cancelled", Run: check})
	if err != nil {
		t.Fatal(err)
	}
	unregister()
	first, err := nethttp.New(nethttp.Config{})
	if err != nil {
		t.Fatal(err)
	}
	second, err := nethttp.New(nethttp.Config{})
	if err != nil {
		t.Fatal(err)
	}
	if err := bindings.SetProvider(first); err != nil || !processlifecycle.HasProvider(&registry) {
		t.Fatalf("could not apply deferred checks: %v", err)
	}
	if reports := first.IsReady(ctx).Checks; len(reports) != 1 || reports[0].Name != "database" {
		t.Fatalf("initial deferred registrations = %+v", reports)
	}
	if err := bindings.SetProvider(second); err != nil {
		t.Fatal(err)
	}
	if reports := first.IsReady(ctx).Checks; len(reports) != 0 {
		t.Fatalf("old provider retained active registrations: %+v", reports)
	}
	if reports := second.IsReady(ctx).Checks; len(reports) != 1 || reports[0].Name != "database" {
		t.Fatalf("new provider did not receive existing registrations: %+v", reports)
	}
	remove()
	if reports := second.IsReady(ctx).Checks; len(reports) != 0 {
		t.Fatalf("cancelled registration still executed: %+v", reports)
	}
}

func TestProcessLifecycleHTTPDrainLive(t *testing.T) {
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer listener.Close()
	endpoint := "http://" + listener.Addr().String()
	p, err := nethttp.New(nethttp.Config{ConsecutiveProbes: 1})
	if err != nil {
		t.Fatal(err)
	}
	started, draining, release := make(chan struct{}), make(chan struct{}), make(chan struct{})
	if _, err := p.RegisterDrainHook(processlifecycle.DrainHook{Name: "checkpoint", Run: func(_ context.Context, reason string) error {
		close(draining)
		if reason != "context canceled" {
			return errors.New("unexpected drain reason")
		}
		return nil
	}}); err != nil {
		t.Fatal(err)
	}
	var hooks []string
	for _, hook := range []processlifecycle.ShutdownHook{
		{Name: "database", Order: 20, Run: func(context.Context) error { hooks = append(hooks, "database"); return nil }},
		{Name: "queue", Order: 10, Run: func(context.Context) error { hooks = append(hooks, "queue"); return nil }},
	} {
		if _, err := p.RegisterShutdownHook(hook); err != nil {
			t.Fatal(err)
		}
	}
	server := &http.Server{ReadHeaderTimeout: time.Second, Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		close(started)
		select {
		case <-release:
			_, _ = w.Write([]byte("finished"))
		case <-r.Context().Done():
		}
	})}
	type stopped struct {
		report processlifecycle.ShutdownReport
		err    error
	}
	result := make(chan stopped, 1)
	flip := 300 * time.Millisecond
	go func() {
		report, err := nethttp.Serve(ctx, server, listener, p, nethttp.ServeOptions{FlipWait: &flip, DrainTimeout: time.Second,
			HTTPOptions: nethttp.HTTPOptions{DrainingHeaders: func(*http.Request) http.Header { return http.Header{"X-Go-Draining": {"true"}} }}})
		result <- stopped{report, err}
	}()
	client := &http.Client{Timeout: 2 * time.Second}
	defer client.CloseIdleConnections()
	deadline := time.Now().Add(time.Second)
	for !p.IsWarm() || p.State() != processlifecycle.Ready {
		if time.Now().After(deadline) {
			t.Fatal("server did not finish booting")
		}
		time.Sleep(time.Millisecond)
	}
	var health struct {
		Status   string `json:"status"`
		InFlight int    `json:"inFlightRequests"`
	}
	read := func(path string, code int) *http.Response {
		t.Helper()
		r, err := client.Get(endpoint + path)
		if err != nil {
			t.Fatal(err)
		}
		defer r.Body.Close()
		if r.StatusCode != code || r.Header.Get("Cache-Control") != "no-store" || json.NewDecoder(r.Body).Decode(&health) != nil {
			t.Fatalf("probe %s = %d %+v", path, r.StatusCode, health)
		}
		return r
	}
	read("/health/ready", 200)
	if health.Status != "ready" || health.InFlight != 0 {
		t.Fatalf("server readiness before work = %+v", health)
	}
	response := make(chan string, 1)
	go func() {
		r, err := client.Get(endpoint + "/go-work")
		if err != nil {
			response <- "request failed"
			return
		}
		defer r.Body.Close()
		body, _ := io.ReadAll(r.Body)
		response <- string(body)
	}()
	<-started
	cancel()
	<-draining
	if r := read("/health/ready", 503); !r.Close || r.Header.Get("X-Go-Draining") != "true" || health.Status != "draining" || health.InFlight != 1 {
		t.Fatalf("draining readiness = %+v, connection close=%v", health, r.Close)
	}
	read("/health/live", 200)
	if health.Status != "live" {
		t.Fatalf("draining liveness = %+v", health)
	}
	close(release)
	if body := <-response; body != "finished" {
		t.Fatalf("in-flight response %q was lost", body)
	}
	completed := <-result
	if completed.err != nil || completed.report.State != processlifecycle.Stopped || completed.report.Reason != "context canceled" ||
		completed.report.InFlightAtStart != 0 || !slices.Equal(hooks, []string{"queue", "database"}) {
		t.Fatalf("graceful shutdown = %+v, %v, %v", completed.report, hooks, completed.err)
	}
	if _, err := p.RunShutdownHooks(t.Context(), "second"); err != nil || len(hooks) != 2 || p.IsLive(t.Context()).Live {
		t.Fatalf("shutdown repeated hooks or stayed live: %v, %v", hooks, err)
	}
}

func TestProcessLifecycleSignalLive(t *testing.T) {
	if os.Getenv("MOLECULE_TEST_LIFECYCLE_CHILD") == "1" {
		listener, err := net.Listen("tcp", "127.0.0.1:0")
		if err != nil {
			t.Fatal(err)
		}
		p, err := nethttp.New(nethttp.Config{ConsecutiveProbes: 1})
		if err != nil {
			t.Fatal(err)
		}
		fmt.Fprintln(os.Stdout, listener.Addr().String())
		report, err := nethttp.ServeSignals(t.Context(), &http.Server{Handler: http.NotFoundHandler(), ReadHeaderTimeout: time.Second}, listener, p, nethttp.ServeOptions{})
		if err != nil || report.Reason != "SIGTERM" || report.State != processlifecycle.Stopped {
			t.Fatalf("signal shutdown = %+v, %v", report, err)
		}
		fmt.Fprintln(os.Stdout, "stopped")
		return
	}
	if runtime.GOOS == "windows" {
		t.Skip("SIGTERM is a Unix process signal")
	}
	ctx, cancel := context.WithTimeout(t.Context(), 8*time.Second)
	defer cancel()
	command := exec.CommandContext(ctx, os.Args[0], "-test.run=^TestProcessLifecycleSignalLive$")
	command.Env = append(os.Environ(), "MOLECULE_TEST_LIFECYCLE_CHILD=1")
	stdout, err := command.StdoutPipe()
	if err != nil || command.Start() != nil {
		t.Fatal("could not start lifecycle fixture process")
	}
	t.Cleanup(func() {
		if command.ProcessState == nil {
			_ = command.Process.Kill()
			_ = command.Wait()
		}
	})
	lines := bufio.NewScanner(stdout)
	if !lines.Scan() {
		t.Fatal("fixture did not start an HTTP listener")
	}
	client := &http.Client{Timeout: 200 * time.Millisecond}
	defer client.CloseIdleConnections()
	endpoint := "http://" + lines.Text() + "/health/ready"
	for {
		response, err := client.Get(endpoint)
		if err == nil {
			_ = response.Body.Close()
			if response.StatusCode == 200 {
				break
			}
		}
		if ctx.Err() != nil {
			t.Fatal("fixture did not become ready")
		}
		time.Sleep(10 * time.Millisecond)
	}
	if err := command.Process.Signal(syscall.SIGTERM); err != nil {
		t.Fatal(err)
	}
	if !lines.Scan() || lines.Text() != "stopped" {
		t.Fatalf("fixture did not drain on SIGTERM: %s", lines.Text())
	}
	for lines.Scan() {
	}
	if err := command.Wait(); err != nil {
		t.Fatal(err)
	}
}
