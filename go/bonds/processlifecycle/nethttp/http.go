package nethttp

import (
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"net"
	"net/http"
	"os"
	"os/signal"
	"syscall"
	"time"

	"github.com/molecule-dev/molecule/go/core/config"
	"github.com/molecule-dev/molecule/go/core/processlifecycle"
)

// ErrForcedShutdown is returned when another signal interrupts draining.
var ErrForcedShutdown = errors.New("lifecycle: a second signal forced shutdown")

type HTTPOptions struct {
	DisableHealthRoutes bool
	DrainingHeaders     func(*http.Request) http.Header
	BeforeProbe         func(http.ResponseWriter, *http.Request)
}

// Handler counts ordinary requests for their full handler lifetime and serves both probe routes.
func Handler(provider processlifecycle.Provider, next http.Handler, options HTTPOptions) http.Handler {
	if next == nil {
		next = http.DefaultServeMux
	}
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		ApplyDrainingResponseHeaders(w, provider, nil)
		probe := r.URL.Path == "/health/ready" || r.URL.Path == "/health/live"
		if !options.DisableHealthRoutes && probe && (r.Method == http.MethodGet || r.Method == http.MethodHead) {
			if options.BeforeProbe != nil {
				options.BeforeProbe(w, r)
			}
			if r.URL.Path == "/health/ready" {
				readiness(w, r, provider.IsReady(r.Context()), options.DrainingHeaders)
			} else {
				liveness(w, provider.IsLive(r.Context()))
			}
			return
		}
		if !probe {
			release := provider.BeginRequest()
			defer release()
		}
		next.ServeHTTP(w, r)
	})
}

// ApplyDrainingResponseHeaders marks a draining connection. Supply handoff
// headers only when the request was refused before the application ran.
func ApplyDrainingResponseHeaders(w http.ResponseWriter, provider processlifecycle.Provider, headers http.Header) {
	if !provider.IsDraining() {
		return
	}
	for name, values := range headers {
		w.Header()[http.CanonicalHeaderKey(name)] = append([]string(nil), values...)
	}
	w.Header().Set("Connection", "close")
}

// DrainHeaderHandler can wrap a server that owns its own request counter.
func DrainHeaderHandler(provider processlifecycle.Provider, next http.Handler) http.Handler {
	if next == nil {
		next = http.DefaultServeMux
	}
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		ApplyDrainingResponseHeaders(w, provider, nil)
		next.ServeHTTP(w, r)
	})
}

func readiness(w http.ResponseWriter, r *http.Request, report processlifecycle.ReadinessReport, headers func(*http.Request) http.Header) {
	status := "not_ready"
	if report.Ready {
		status = "ready"
	} else if report.Draining {
		status = "draining"
		if headers != nil {
			for name, values := range headers(r) {
				w.Header()[http.CanonicalHeaderKey(name)] = append([]string(nil), values...)
			}
		}
		w.Header().Set("Connection", "close")
	}
	writeHealth(w, report.Ready, struct {
		Status           string                         `json:"status"`
		State            processlifecycle.State         `json:"state"`
		Warm             bool                           `json:"warm"`
		InFlightRequests int                            `json:"inFlightRequests"`
		Checks           []processlifecycle.CheckReport `json:"checks"`
	}{status, report.State, report.Warm, report.InFlightRequests, report.Checks})
}

func liveness(w http.ResponseWriter, report processlifecycle.LivenessReport) {
	status := "not_live"
	if report.Live {
		status = "live"
	}
	writeHealth(w, report.Live, struct {
		Status   string                         `json:"status"`
		UptimeMS int64                          `json:"uptimeMs"`
		Checks   []processlifecycle.CheckReport `json:"checks"`
	}{status, report.UptimeMS, report.Checks})
}

func writeHealth(w http.ResponseWriter, healthy bool, body any) {
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	if !healthy {
		w.WriteHeader(http.StatusServiceUnavailable)
	}
	_ = json.NewEncoder(w).Encode(body)
}

type ServeOptions struct {
	HTTPOptions
	FlipWait      *time.Duration
	DrainTimeout  time.Duration
	ProbeInterval time.Duration
	ProbeTimeout  time.Duration
	Production    bool
	Settings      config.Provider
	Logger        *slog.Logger
}

// FlipWindow derives the routing delay needed for three missed probes plus a margin.
func FlipWindow(interval, timeout time.Duration) time.Duration {
	if interval <= 0 {
		return 0
	}
	return 3*interval + timeout + 2*time.Second
}

// Serve owns the server until ctx is cancelled or the listener fails. Hooks
// still get their configured time after cancellation so they can release resources.
func Serve(ctx context.Context, server *http.Server, listener net.Listener, provider processlifecycle.Provider, options ServeOptions) (processlifecycle.ShutdownReport, error) {
	return serve(ctx, nil, server, listener, provider, options)
}

// ServeSignals stops the server on cancellation, SIGINT, or SIGTERM.
func ServeSignals(ctx context.Context, server *http.Server, listener net.Listener, provider processlifecycle.Provider, options ServeOptions) (processlifecycle.ShutdownReport, error) {
	signals := make(chan os.Signal, 2)
	signal.Notify(signals, os.Interrupt, syscall.SIGTERM)
	defer signal.Stop(signals)
	return serve(ctx, signals, server, listener, provider, options)
}

func serve(ctx context.Context, signals <-chan os.Signal, server *http.Server, listener net.Listener, provider processlifecycle.Provider, options ServeOptions) (processlifecycle.ShutdownReport, error) {
	if server == nil || listener == nil || provider == nil || options.DrainTimeout < 0 || options.ProbeInterval < 0 || options.ProbeTimeout < 0 ||
		options.ProbeInterval > time.Hour || options.ProbeTimeout > time.Hour || options.FlipWait != nil && *options.FlipWait < 0 {
		return processlifecycle.ShutdownReport{}, errors.New("lifecycle: valid server, listener, provider, and timings are required")
	}
	timings := ResolveShutdownTimings(options)
	if timings.Warning != "" {
		log := options.Logger
		if log == nil {
			log = slog.Default()
		}
		log.WarnContext(ctx, timings.Warning)
	}
	server.Handler = Handler(provider, server.Handler, options.HTTPOptions)
	result := make(chan error, 1)
	go func() { result <- server.Serve(listener) }()
	provider.MarkReady()
	reason := "context canceled"
	var serveErr error
	var serverExited bool
	select {
	case <-ctx.Done():
	case stoppedBy := <-signals:
		reason = "SIGTERM"
		if stoppedBy == os.Interrupt {
			reason = "SIGINT"
		}
	case serveErr = <-result:
		serverExited, reason = true, "server stopped"
	}
	shutdownContext, cancelShutdown := context.WithCancelCause(context.Background())
	defer cancelShutdown(nil)
	if signals != nil {
		go func() {
			select {
			case <-signals:
				cancelShutdown(ErrForcedShutdown)
			case <-shutdownContext.Done():
			}
		}()
	}
	provider.StartDraining(reason)
	_, drainErr := provider.RunDrainHooks(shutdownContext, reason)
	if !serverExited && timings.FlipWait > 0 {
		timer := time.NewTimer(timings.FlipWait)
		select {
		case <-timer.C:
		case <-shutdownContext.Done():
		}
		timer.Stop()
	}
	if errors.Is(context.Cause(shutdownContext), ErrForcedShutdown) {
		return processlifecycle.ShutdownReport{}, errors.Join(ErrForcedShutdown, server.Close())
	}
	deadline, cancel := context.WithTimeout(shutdownContext, timings.DrainTimeout)
	defer cancel()
	shutdownErr := server.Shutdown(deadline)
	var forceErr error
	if shutdownErr != nil {
		forceErr = server.Close()
	}
	if !serverExited {
		serveErr = <-result
	}
	if errors.Is(serveErr, http.ErrServerClosed) {
		serveErr = nil
	}
	if errors.Is(context.Cause(shutdownContext), ErrForcedShutdown) {
		return processlifecycle.ShutdownReport{}, errors.Join(ErrForcedShutdown, drainErr, shutdownErr, forceErr)
	}
	shutdown, hooksErr := provider.RunShutdownHooks(shutdownContext, reason)
	if errors.Is(context.Cause(shutdownContext), ErrForcedShutdown) {
		return shutdown, errors.Join(ErrForcedShutdown, drainErr, shutdownErr, forceErr, hooksErr)
	}
	return shutdown, errors.Join(serveErr, drainErr, shutdownErr, forceErr, hooksErr)
}
