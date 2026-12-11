package nethttp

import (
	"context"
	"errors"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"sync/atomic"
	"syscall"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/core/processlifecycle"
)

type settings map[string]string

func (s settings) Lookup(key string) (string, bool) {
	value, ok := s[key]
	return value, ok
}

type unavailableSettings struct{}

func (unavailableSettings) Lookup(string) (string, bool) { panic("go unavailable fixture") }

func TestLifecycleShutdownTimingsAndHeaders(t *testing.T) {
	t.Setenv("NODE_ENV", "production")
	t.Setenv("LB_HEALTHCHECK_INTERVAL_MS", "")
	t.Setenv("LB_HEALTHCHECK_TIMEOUT_MS", "")
	t.Setenv("SHUTDOWN_LB_FLIP_WAIT_MS", "")
	t.Setenv("SHUTDOWN_TIMEOUT_MS", "")
	if timings := ResolveShutdownTimings(ServeOptions{}); timings.FlipWait != 5*time.Second || timings.DrainTimeout != 25*time.Second || timings.Warning != "" {
		t.Fatal("production lifecycle defaults changed")
	}
	t.Setenv("LB_HEALTHCHECK_INTERVAL_MS", "0x3e8")
	t.Setenv("LB_HEALTHCHECK_TIMEOUT_MS", "2.5e2")
	t.Setenv("SHUTDOWN_TIMEOUT_MS", "1000")
	bonded := settings{"SHUTDOWN_TIMEOUT_MS": "0", "LB_HEALTHCHECK_TIMEOUT_MS": "\ufeff"}
	if timings := ResolveShutdownTimings(ServeOptions{Settings: bonded}); timings.FlipWait != 5250*time.Millisecond || timings.DrainTimeout != 0 || timings.Warning != "" {
		t.Fatal("declared health timings or an explicit bonded zero were lost")
	}
	t.Setenv("SHUTDOWN_LB_FLIP_WAIT_MS", "4_000")
	if timings := ResolveShutdownTimings(ServeOptions{Settings: unavailableSettings{}}); timings.FlipWait != 5250*time.Millisecond || timings.DrainTimeout != time.Second {
		t.Fatal("unusable flip configuration did not fall back to the declared health check")
	}
	out := 500 * time.Millisecond
	if timings := ResolveShutdownTimings(ServeOptions{FlipWait: &out}); timings.FlipWait != out || !strings.Contains(timings.Warning, "SHUTDOWN_LB_FLIP_WAIT_MS to 5250") {
		t.Fatal("insufficient explicit delay did not warn with its required setting")
	}
	provider, err := New(Config{})
	if err != nil {
		t.Fatal(err)
	}
	request := httptest.NewRequest(http.MethodGet, "/go-custom-counter", nil)
	response := httptest.NewRecorder()
	wrapped := DrainHeaderHandler(provider, http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		if provider.InFlightRequests() != 0 {
			t.Error("drain-only middleware counted an application-owned request")
		}
		w.WriteHeader(http.StatusAccepted)
	}))
	wrapped.ServeHTTP(response, request)
	if response.Header().Get("Connection") != "" {
		t.Fatal("drain-only headers changed ready traffic")
	}
	provider.StartDraining("go-roster")
	response = httptest.NewRecorder()
	wrapped.ServeHTTP(response, request)
	if response.Header().Get("Connection") != "close" || response.Code != http.StatusAccepted {
		t.Fatal("drain-only middleware changed the response status or kept a connection reusable")
	}
}

func TestLifecycleSecondSignalInterruptsLiveDrain(t *testing.T) {
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer listener.Close()
	provider, err := New(Config{})
	if err != nil {
		t.Fatal(err)
	}
	drainStarted := make(chan struct{})
	var shutdownRuns atomic.Int32
	_, err = provider.RegisterDrainHook(processlifecycle.DrainHook{Name: "go-signal-drain", Run: func(context.Context, string) error {
		close(drainStarted)
		return nil
	}})
	if err != nil {
		t.Fatal(err)
	}
	_, err = provider.RegisterShutdownHook(processlifecycle.ShutdownHook{Name: "go-signal-shutdown", Run: func(context.Context) error {
		shutdownRuns.Add(1)
		return nil
	}})
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	signals := make(chan os.Signal, 2)
	server := &http.Server{Handler: http.NotFoundHandler(), ReadHeaderTimeout: time.Second}
	wait := 10 * time.Second
	finished := make(chan error, 1)
	go func() {
		_, err := serve(ctx, signals, server, listener, provider, ServeOptions{FlipWait: &wait})
		finished <- err
	}()
	signals <- syscall.SIGTERM
	select {
	case <-drainStarted:
	case <-ctx.Done():
		t.Fatal("first signal did not start the live drain")
	}
	signals <- os.Interrupt
	select {
	case err := <-finished:
		if !errors.Is(err, ErrForcedShutdown) || shutdownRuns.Load() != 0 {
			t.Fatalf("the second signal did not interrupt the flip window safely: %v", err)
		}
	case <-ctx.Done():
		t.Fatal("second signal did not interrupt the flip window")
	}
}
