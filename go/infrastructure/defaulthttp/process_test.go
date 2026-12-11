package defaulthttp_test

import (
	"context"
	"crypto/tls"
	"crypto/x509"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/http"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/molecule-dev/molecule/go/bonds/processlifecycle/nethttp"
	"github.com/molecule-dev/molecule/go/core/logger"
	"github.com/molecule-dev/molecule/go/core/processlifecycle"
	"github.com/molecule-dev/molecule/go/core/secrets"
	"github.com/molecule-dev/molecule/go/infrastructure/bond"
	"github.com/molecule-dev/molecule/go/infrastructure/defaulthttp"
	"github.com/molecule-dev/molecule/go/middleware/httpmiddleware"
)

type reportSink chan string

func (sink reportSink) Log(_ context.Context, _ logger.Level, message string, fields ...logger.Field) {
	sink <- fmt.Sprint(message, " ", fields)
}

func TestStandardProcessServesLiveReadinessAndDrains(t *testing.T) {
	t.Run("http", func(t *testing.T) { standardProcess(t, false) })
	t.Run("https", func(t *testing.T) { standardProcess(t, true) })
}

func TestStandardProcessCleansUpFailedStartup(t *testing.T) {
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	listener, err := new(net.ListenConfig).Listen(ctx, "tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer listener.Close()
	var closed atomic.Int32
	startupFailure := errors.New("go-startup-fixture")
	options := defaulthttp.Options{
		Setup: func(_ context.Context, registry *bond.Registry) error {
			provider, err := processlifecycle.GetProvider(registry)
			if err != nil {
				return err
			}
			_, err = provider.RegisterShutdownHook(processlifecycle.ShutdownHook{Name: "go-resource", Run: func(ctx context.Context) error {
				if err := ctx.Err(); err != nil {
					return err
				}
				closed.Add(1)
				return nil
			}})
			return err
		},
		AfterSetup: func(context.Context, *bond.Registry) error {
			cancel()
			return startupFailure
		},
		Mount: func(context.Context, chi.Router) error { return nil },
	}
	report, err := defaulthttp.Serve(ctx, listener, options, nethttp.ServeOptions{DrainTimeout: time.Second})
	if !errors.Is(err, startupFailure) || report.State != processlifecycle.Stopped || report.Reason != "startup failed" ||
		closed.Load() != 1 || len(report.Hooks) != 1 || !report.Hooks[0].OK {
		t.Fatal("the canceled startup did not report and release its registered resource")
	}
	if conn, err := net.DialTimeout("tcp", listener.Addr().String(), time.Second); err == nil {
		_ = conn.Close()
		t.Fatal("the failed startup retained its listener")
	}
}

func TestStandardProcessCanLeaveLifecycleWithCaller(t *testing.T) {
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	listener, err := new(net.ListenConfig).Listen(ctx, "tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer listener.Close()
	options := defaulthttp.Options{
		DisableLifecycle: true,
		Setup: func(_ context.Context, registry *bond.Registry) error {
			if _, err := processlifecycle.GetProvider(registry); !errors.Is(err, processlifecycle.ErrUnbonded) {
				return errors.New("a disabled server unexpectedly bonded the lifecycle provider")
			}
			cors, err := httpmiddleware.NewHonoCORS(httpmiddleware.HonoCORSDefaults(nil))
			if err != nil {
				return err
			}
			return errors.Join(
				bond.Register(registry, httpmiddleware.BodyParserCategory, httpmiddleware.HonoBodyParser),
				bond.Register(registry, httpmiddleware.CookieParserCategory, httpmiddleware.HonoCookieParser),
				bond.Register(registry, httpmiddleware.CORSCategory, cors),
			)
		},
		Mount: func(_ context.Context, router chi.Router) error {
			router.Get("/go-legacy", func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusNoContent) })
			return nil
		},
	}
	done := make(chan error, 1)
	go func() {
		_, err := defaulthttp.Serve(ctx, listener, options, nethttp.ServeOptions{DrainTimeout: time.Second})
		done <- err
	}()
	client := &http.Client{Timeout: 3 * time.Second}
	defer client.CloseIdleConnections()
	base := "http://" + listener.Addr().String()
	for _, route := range []struct {
		path   string
		status int
	}{
		{"/api/go-legacy", http.StatusNoContent},
		{"/health", http.StatusOK},
		{"/health/ready", http.StatusNotFound},
		{"/health/live", http.StatusNotFound},
	} {
		response, err := client.Get(base + route.path)
		if err != nil {
			t.Fatal("the server did not serve the configured routes")
		}
		response.Body.Close()
		if response.StatusCode != route.status {
			t.Fatalf("%s returned %d with lifecycle disabled", route.path, response.StatusCode)
		}
	}
	cancel()
	select {
	case err := <-done:
		if err != nil {
			t.Fatalf("caller-canceled server did not shut down: %v", err)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("caller cancellation left the HTTP server running")
	}
}

func standardProcess(t *testing.T, useTLS bool) {
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	listener, err := new(net.ListenConfig).Listen(ctx, "tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer listener.Close()
	registry := new(bond.Registry)
	diagnostics := make(reportSink, 4)
	if err := bond.Register[logger.Logger](registry, logger.Category, diagnostics); err != nil {
		t.Fatal(err)
	}
	const binding = "GO_PROCESS_REPORT_FIXTURE"
	const configuredValue = "go-value-not-for-startup-logs"
	t.Setenv(binding, configuredValue)
	t.Setenv("GO_PROCESS_REPORT_MISSING", "")
	configuration := secrets.New(registry)
	if err := configuration.Register(secrets.Definition{Key: binding}, secrets.Definition{Key: "GO_PROCESS_REPORT_MISSING"}); err != nil {
		t.Fatal(err)
	}
	var dependencyReady atomic.Bool
	draining, release := make(chan struct{}), make(chan struct{}, 1)
	options := defaulthttp.Options{
		Registry: registry, Production: true, Configuration: configuration,
		Migrate: func(context.Context) error {
			_, err := processlifecycle.GetProvider(registry)
			return err
		},
		Setup: func(_ context.Context, registry *bond.Registry) error {
			provider, err := processlifecycle.GetProvider(registry)
			if err != nil {
				return err
			}
			_, checkErr := provider.RegisterReadinessCheck(processlifecycle.Check{Name: "go-dependency", Run: func(context.Context) processlifecycle.CheckResult {
				return processlifecycle.CheckResult{OK: dependencyReady.Load()}
			}})
			_, drainErr := provider.RegisterDrainHook(processlifecycle.DrainHook{Name: "go-drain", Run: func(ctx context.Context, _ string) error {
				close(draining)
				select {
				case <-release:
					return nil
				case <-ctx.Done():
					return ctx.Err()
				}
			}})
			cors, err := httpmiddleware.NewHonoCORS(httpmiddleware.HonoCORSDefaults(nil))
			if err != nil {
				return err
			}
			return errors.Join(checkErr, drainErr,
				bond.Register(registry, httpmiddleware.BodyParserCategory, httpmiddleware.HonoBodyParser),
				bond.Register(registry, httpmiddleware.CookieParserCategory, httpmiddleware.HonoCookieParser),
				bond.Register(registry, httpmiddleware.CORSCategory, cors),
			)
		},
		Mount: func(_ context.Context, router chi.Router) error {
			router.Get("/go-process", func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusNoContent) })
			return nil
		},
	}
	client := &http.Client{Timeout: 3 * time.Second}
	scheme := "http"
	if useTLS {
		options.TLS, err = defaulthttp.DevelopmentTLS()
		if err != nil {
			t.Fatal(err)
		}
		certificate, err := x509.ParseCertificate(options.TLS.Certificates[0].Certificate[0])
		if err != nil || certificate.VerifyHostname("127.0.0.1") != nil {
			t.Fatal("the local development certificate does not cover loopback")
		}
		roots := x509.NewCertPool()
		roots.AddCert(certificate)
		client.Transport = &http.Transport{TLSClientConfig: &tls.Config{RootCAs: roots, MinVersion: tls.VersionTLS12}}
		scheme = "https"
	}
	defer client.CloseIdleConnections()
	type completed struct {
		report processlifecycle.ShutdownReport
		err    error
	}
	done := make(chan completed, 1)
	go func() {
		flip := time.Millisecond
		report, err := defaulthttp.Serve(ctx, listener, options, nethttp.ServeOptions{
			FlipWait: &flip, DrainTimeout: time.Second,
		})
		done <- completed{report, err}
	}()
	defer close(release)
	address := scheme + "://" + listener.Addr().String()
	check := func(path, state string, status int) bool {
		t.Helper()
		response, err := client.Get(address + path)
		if err != nil {
			t.Fatal(err)
		}
		defer response.Body.Close()
		if response.Header.Get("X-Frame-Options") != "DENY" || response.Header.Get("Strict-Transport-Security") == "" {
			t.Fatal("process route lost standard transport headers")
		}
		if state == "" {
			return response.StatusCode == status
		}
		var body struct{ Status string }
		return json.NewDecoder(response.Body).Decode(&body) == nil && response.StatusCode == status && body.Status == state
	}
	if !check("/health/live", "live", http.StatusOK) || !check("/health/ready", "not_ready", http.StatusServiceUnavailable) ||
		!check("/api/go-process", "", http.StatusNoContent) {
		t.Fatal("starting server did not report dependency readiness independently of liveness")
	}
	var missing, counted bool
	for range 2 {
		select {
		case entry := <-diagnostics:
			if strings.Contains(entry, configuredValue) {
				t.Fatal("startup report exposed a configuration value")
			}
			missing = missing || strings.Contains(entry, "GO_PROCESS_REPORT_MISSING")
			counted = counted || strings.Contains(entry, "configured 1")
		case <-time.After(time.Second):
			t.Fatal("the server did not report its declared configuration")
		}
	}
	if !missing || !counted {
		t.Fatal("startup report did not distinguish configured and missing variables")
	}
	dependencyReady.Store(true)
	deadline := time.After(time.Second)
	for !check("/health/ready", "ready", http.StatusOK) {
		select {
		case <-deadline:
			t.Fatal("ready dependency did not restore readiness")
		case <-time.After(10 * time.Millisecond):
		}
	}
	cancel()
	select {
	case <-draining:
	case <-time.After(time.Second):
		t.Fatal("shutdown did not reach the application drain hook")
	}
	if !check("/health/ready", "draining", http.StatusServiceUnavailable) {
		t.Fatal("readiness did not fall while the server drained")
	}
	release <- struct{}{}
	select {
	case result := <-done:
		if result.err != nil || result.report.State != processlifecycle.Stopped {
			t.Fatalf("unexpected shutdown result: %v", result.err)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("server did not finish after the drain hook released it")
	}
}
