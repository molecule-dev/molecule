package defaulthttp

import (
	"context"
	"crypto/tls"
	"errors"
	"net"
	"net/http"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/processlifecycle/nethttp"
	"github.com/molecule-dev/molecule/go/core/processlifecycle"
	"github.com/molecule-dev/molecule/go/core/secrets"
)

// Serve owns listener for the lifetime of the standard API server. Readiness
// checks and shutdown hooks can be registered during application setup.
func Serve(ctx context.Context, listener net.Listener, options Options, lifecycle nethttp.ServeOptions, hooks ...ServerCreatedHook) (processlifecycle.ShutdownReport, error) {
	if listener == nil {
		return processlifecycle.ShutdownReport{}, errors.New("server: a listener is required")
	}
	defer listener.Close()
	options.Registry = serverRegistry(options.Registry)
	if options.Lifecycle == nil && !options.DisableLifecycle {
		provider, err := processlifecycle.GetProvider(options.Registry)
		if errors.Is(err, processlifecycle.ErrUnbonded) {
			provider, err = nethttp.New(nethttp.Config{})
		}
		if err != nil {
			return processlifecycle.ShutdownReport{}, err
		}
		options.Lifecycle = provider
	}
	server, err := NewHTTPServer(ctx, listener.Addr().String(), options, hooks...)
	if err != nil {
		_ = listener.Close()
		if options.DisableLifecycle {
			return processlifecycle.ShutdownReport{}, err
		}
		provider, providerErr := processlifecycle.GetProvider(options.Registry)
		if providerErr != nil {
			return processlifecycle.ShutdownReport{}, err
		}
		// Startup may have opened resources before a later hook returned an
		// error or the caller canceled. Release them before returning ownership.
		cleanup, cancel := context.WithTimeout(context.WithoutCancel(ctx), nethttp.ResolveShutdownTimings(lifecycle).DrainTimeout)
		defer cancel()
		report, cleanupErr := provider.RunShutdownHooks(cleanup, "startup failed")
		return report, errors.Join(err, cleanupErr)
	}
	if options.Configuration != nil {
		go logStartupReport(ctx, options.Configuration)
	}
	if server.TLSConfig != nil {
		listener = tls.NewListener(listener, server.TLSConfig)
	}
	lifecycle.Production = options.Production
	if options.DisableLifecycle {
		return processlifecycle.ShutdownReport{}, serveUnmanaged(ctx, server, listener, nethttp.ResolveShutdownTimings(lifecycle).DrainTimeout)
	}
	provider, err := processlifecycle.GetProvider(options.Registry)
	if err != nil {
		return processlifecycle.ShutdownReport{}, err
	}
	beforeProbe := lifecycle.BeforeProbe
	lifecycle.BeforeProbe = func(w http.ResponseWriter, r *http.Request) {
		setSecurityHeaders(w.Header(), options.Production)
		if beforeProbe != nil {
			beforeProbe(w, r)
		}
	}
	return nethttp.ServeSignals(ctx, server, listener, provider, lifecycle)
}

func serveUnmanaged(ctx context.Context, server *http.Server, listener net.Listener, timeout time.Duration) error {
	served := make(chan error, 1)
	go func() { served <- server.Serve(listener) }()
	var err error
	select {
	case err = <-served:
	case <-ctx.Done():
		shutdown, cancel := context.WithTimeout(context.WithoutCancel(ctx), timeout)
		defer cancel()
		if err = server.Shutdown(shutdown); err != nil {
			err = errors.Join(err, server.Close())
		}
		serveErr := <-served
		if !errors.Is(serveErr, http.ErrServerClosed) {
			err = errors.Join(err, serveErr)
		}
	}
	if errors.Is(err, http.ErrServerClosed) {
		return nil
	}
	return err
}

func logStartupReport(ctx context.Context, service *secrets.Service) {
	defer func() { _ = recover() }()
	ctx, cancel := context.WithTimeout(ctx, 3*time.Second)
	defer cancel()
	if report, err := service.Report(ctx, nil); err == nil {
		service.LogReport(ctx, report)
	}
}
