package conformance

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/errortracking/console"
	"github.com/molecule-dev/molecule/go/bonds/errortracking/sentry"
	"github.com/molecule-dev/molecule/go/core/errortracking"
	"github.com/molecule-dev/molecule/go/core/logger"
	"github.com/molecule-dev/molecule/go/infrastructure/bond"
)

type sink struct {
	level  logger.Level
	fields map[string]any
}

func (s *sink) Log(_ context.Context, level logger.Level, _ string, fields ...logger.Field) {
	s.level = level
	s.fields = make(map[string]any)
	for _, field := range fields {
		s.fields[field.Key] = field.Value
	}
}

type panicProvider struct{}

func (panicProvider) CaptureException(context.Context, any, errortracking.Context) string {
	panic("go-test")
}
func (panicProvider) CaptureMessage(context.Context, string, errortracking.Level, errortracking.Context) string {
	panic("go-test")
}
func (panicProvider) SetUser(*errortracking.User) { panic("go-test") }
func (panicProvider) Flush(context.Context) bool  { panic("go-test") }

func metadata() errortracking.Context {
	type upload struct {
		Safe      string `json:"status"`
		SecretKey string `json:"aws_secret_access_key"`
	}
	return errortracking.Context{Tags: map[string]any{"source": "go-contract", "count": 2, "api_key": "go-synthetic-private"},
		Extra: map[string]any{
			"nested": map[string]any{"password": "go-synthetic-private", "status": "go-kept"},
			"typed":  []upload{{Safe: "go-typed-kept", SecretKey: "go-synthetic-private"}},
			"raw":    json.RawMessage(`{"status":"go-raw-kept","X-Amz-Security-Token":"go-synthetic-private"}`),
		},
		Request: &errortracking.Request{Method: "GET", URL: "https://go-user:go-synthetic-private@example.invalid/api?token=go-synthetic-private&view=full&X-Amz-Signature=go-synthetic-private#ignored",
			Headers: map[string][]string{"Authorization": {"go-synthetic-private"}, "Cookie": {"go-synthetic-private"}, "X-Request-Id": {"go-id"}},
			Query:   map[string]any{"refresh_token": "go-synthetic-private", "view": "full"},
		}}
}

func TestErrorTrackingCoreAndConsole(t *testing.T) {
	ctx := t.Context()
	var disabled errortracking.Tracker
	if disabled.CaptureException(ctx, "go-error", errortracking.Context{}) != "" || !disabled.Flush(ctx) {
		t.Fatal("the optional tracker changed an application's behavior without a provider")
	}
	broken := errortracking.Tracker{Provider: panicProvider{}}
	if broken.CaptureException(ctx, "go-error", errortracking.Context{}) != "" ||
		broken.CaptureMessage(ctx, "go-message", errortracking.Info, errortracking.Context{}) != "" || broken.Flush(ctx) {
		t.Fatal("an unavailable reporter leaked a failure into an application")
	}
	broken.SetUser(nil)
	output := new(sink)
	provider, err := console.New(output)
	if err != nil {
		t.Fatal(err)
	}
	registry := new(bond.Registry)
	if err := bond.Register[errortracking.Provider](registry, errortracking.Category, provider); err != nil {
		t.Fatal("console reporter did not bind")
	}
	active, ok := bond.Get[errortracking.Provider](registry, errortracking.Category)
	if !ok {
		t.Fatal("normalized interface was absent from the registry")
	}
	tracking := errortracking.Tracker{Provider: active}
	tracking.SetUser(&errortracking.User{ID: "go-default"})
	input := metadata()
	input.User = &errortracking.User{ID: "go-event-user"}
	id := tracking.CaptureMessage(ctx, "go-message", errortracking.Warning, input)
	body, _ := json.Marshal(output.fields)
	if id == "" || output.level != logger.Warn || strings.Contains(string(body), "go-synthetic-private") ||
		!strings.Contains(string(body), "go-id") || !strings.Contains(string(body), "go-event-user") || !strings.Contains(string(body), "go-kept") ||
		!strings.Contains(string(body), "go-typed-kept") || !strings.Contains(string(body), "go-raw-kept") {
		t.Fatal("console severity, per-event metadata or credential filtering did not pass")
	}
	tracking.CaptureException(ctx, errors.New("go-probe"), errortracking.Context{})
	if current, _ := output.fields["user"].(*errortracking.User); current == nil || current.ID != "go-default" || output.level != logger.Error {
		t.Fatal("exception level or default user marking was lost")
	}
	tracking.SetUser(nil)
	tracking.CaptureMessage(ctx, "go-info", "", errortracking.Context{})
	if output.fields["user"] != nil || output.level != logger.Info || !tracking.Flush(ctx) {
		t.Fatal("user reset, default level or synchronous flush failed")
	}
}

func TestSentryEnvelopeProtocol(t *testing.T) {
	received := make(chan string, 3)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != "POST" || r.URL.Path != "/go-base/api/17/envelope/" ||
			r.Header.Get("Content-Type") != "application/x-sentry-envelope" || !strings.Contains(r.Header.Get("X-Sentry-Auth"), "sentry_key=go-fixture") {
			t.Error("Sentry adapter did not use the configured project's envelope endpoint")
		}
		body, err := io.ReadAll(io.LimitReader(r.Body, 1<<20))
		if err != nil {
			t.Error("could not read local Sentry envelope")
		}
		received <- string(body)
		w.WriteHeader(http.StatusAccepted)
	}))
	defer server.Close()
	dsn := strings.Replace(server.URL, "http://", "http://go-fixture@", 1) + "/go-base/17"
	provider, err := sentry.New(sentry.Config{DSN: dsn, Environment: "go-acceptance", HTTPClient: server.Client()})
	if err != nil {
		t.Fatal(err)
	}
	provider.SetUser(&errortracking.User{ID: "go-sentry-user"})
	message := provider.CaptureMessage(t.Context(), "go-warning", errortracking.Warning, metadata())
	provider.SetUser(nil)
	exception := provider.CaptureException(t.Context(), errors.New("go-error"), errortracking.Context{})
	deadline, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()
	if message == "" || exception == "" || message == exception || !provider.Flush(deadline) || len(received) != 2 {
		t.Fatal("Sentry SDK did not issue IDs and drain its asynchronous transport")
	}
	first, second := <-received, <-received
	if !strings.Contains(first, `"level":"warning"`) || !strings.Contains(first, `"count":"2"`) ||
		!strings.Contains(first, "go-typed-kept") || !strings.Contains(first, "go-raw-kept") ||
		!strings.Contains(first, "go-kept") || !strings.Contains(first, "go-sentry-user") || !strings.Contains(first, "go-acceptance") || strings.Contains(first, "go-synthetic-private") ||
		!strings.Contains(second, `"exception":`) || !strings.Contains(second, "go-error") || strings.Contains(second, "go-sentry-user") {
		t.Fatal("Sentry lost normalized metadata or leaked scoped credentials or users")
	}
	disabled, err := sentry.New(sentry.Config{})
	if err != nil || disabled.CaptureException(t.Context(), "go-probe", errortracking.Context{}) != "" || !disabled.Flush(t.Context()) {
		t.Fatal("unconfigured Sentry tracking did not remain a no-op")
	}
}

func TestSentryLive(t *testing.T) {
	if os.Getenv("MOLECULE_TEST_SENTRY") != "1" || os.Getenv("SENTRY_DSN") == "" {
		t.Skip("requires an opted-in Sentry sandbox DSN")
	}
	config := sentry.ConfigFromEnv()
	config.Environment = "go-codex-sandbox"
	var accepted atomic.Bool
	config.HTTPClient = &http.Client{Transport: sentryProbeTransport{accepted: &accepted}}
	provider, err := sentry.New(config)
	if err != nil {
		t.Fatal("could not configure the isolated Sentry provider")
	}
	deadline, cancel := context.WithTimeout(t.Context(), 15*time.Second)
	defer cancel()
	if provider.CaptureMessage(deadline, "go-codex-environment-verify", errortracking.Info, errortracking.Context{}) == "" || !provider.Flush(deadline) || !accepted.Load() {
		t.Fatal("Sentry did not accept its sandbox event")
	}
}

type sentryProbeTransport struct{ accepted *atomic.Bool }

func (p sentryProbeTransport) RoundTrip(request *http.Request) (*http.Response, error) {
	response, err := http.DefaultTransport.RoundTrip(request)
	if err == nil && response.StatusCode >= 200 && response.StatusCode < 300 {
		p.accepted.Store(true)
	}
	return response, err
}
