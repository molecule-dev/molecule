package e2b

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/core/codesandbox"
	"github.com/molecule-dev/molecule/go/infrastructure/bond"
	"github.com/molecule-dev/molecule/go/internal/vendorwire"
)

func TestE2BScopedControlPlaneAndProcessProtocol(t *testing.T) {
	const own, foreign = "go-sandbox-owned", "go-sandbox-foreign"
	var starts, kills, connects, deletions atomic.Int32
	var paused atomic.Bool
	var pauseConflict atomic.Bool
	var missing atomic.Bool
	writeFrame := func(w http.ResponseWriter, flags byte, payload any) {
		t.Helper()
		frame, err := frameJSON(payload)
		if err != nil {
			t.Error("unable to encode Connect fixture")
			return
		}
		frame[0] = flags
		_, _ = w.Write(frame)
	}
	ownMetadata := map[string]string{scopeLabel: "go-fixture-team", projectLabel: "go-fixture-project"}
	current := func() sandboxWire {
		state := "running"
		if paused.Load() {
			state = "paused"
		}
		return sandboxWire{ID: own, State: state, Metadata: ownMetadata, Template: "go-fixture-template",
			StartedAt: time.Date(2026, 12, 7, 19, 0, 0, 0, time.UTC)}
	}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		guest := strings.HasPrefix(r.URL.Path, "/process.")
		if guest {
			if r.Header.Get("X-Access-Token") != "go-guest-marker" || r.Header.Get("E2b-Sandbox-Id") != own ||
				r.Header.Get("E2b-Sandbox-Port") != "49983" || r.Header.Get("Connect-Protocol-Version") != "1" ||
				r.Header.Get("X-API-Key") != "" {
				t.Error("guest request used incorrect endpoint routing or crossed the credential boundary")
			}
		} else if r.Header.Get("X-API-Key") != "go-api-marker" || r.Header.Get("X-Access-Token") != "" {
			t.Error("control plane request did not use the team credential exclusively")
		}
		switch r.Method + " " + r.URL.Path {
		case "POST /v2/sandboxes":
			var request createWire
			if json.NewDecoder(r.Body).Decode(&request) != nil || request.Template != "go-fixture-template" || request.Timeout != 60 ||
				request.Metadata[scopeLabel] != "go-fixture-team" || request.Metadata[projectLabel] != "go-fixture-project" ||
				request.Network.AllowPublicTraffic || len(request.Network.DenyOut) != 1 || request.Network.DenyOut[0] != "0.0.0.0/0" ||
				len(request.Network.AllowOut) != 1 || r.Header.Get("Idempotency-Key") == "" ||
				!request.AutoPause || request.AutoPauseMemory == nil || !*request.AutoPauseMemory || request.AutoResume == nil || request.AutoResume.Enabled ||
				len(request.Mounts) != 1 || request.Mounts[0].Path != "/workspace/data" || request.Mounts[0].Name != "go-fixture-team-volume" ||
				request.Env["GO_VERIFY"] != "go-fixture-value" {
				t.Error("sandbox creation lost network, persistence, scope, or idempotency settings")
			}
			_ = json.NewEncoder(w).Encode(sandboxWire{ID: own, GuestToken: "go-guest-marker", Domain: "e2b.app"})
		case "GET /sandboxes/" + own:
			if missing.Load() {
				w.WriteHeader(404)
				return
			}
			_ = json.NewEncoder(w).Encode(current())
		case "GET /sandboxes/" + foreign:
			_ = json.NewEncoder(w).Encode(sandboxWire{ID: foreign, State: "running", Metadata: map[string]string{scopeLabel: "go-another-team"}})
		case "GET /v2/sandboxes":
			if r.URL.Query().Get("metadata") != "moleculeScope=go-fixture-team&projectId=go-fixture-project" {
				t.Error("enumeration lost the server-side project scope")
			}
			rows := []sandboxWire{}
			if r.URL.Query().Get("nextToken") == "" {
				w.Header().Set("X-Next-Token", "go-next")
				rows = append(rows, current(), sandboxWire{ID: foreign, State: "running", Metadata: map[string]string{scopeLabel: "go-another-team"}})
			}
			_ = json.NewEncoder(w).Encode(rows)
		case "POST /sandboxes/" + own + "/pause":
			var request struct{ Memory bool }
			if json.NewDecoder(r.Body).Decode(&request) != nil || !request.Memory {
				t.Error("hibernation did not request a memory snapshot")
			}
			if pauseConflict.Load() || paused.Swap(true) {
				w.WriteHeader(http.StatusConflict)
				return
			}
			w.WriteHeader(http.StatusNoContent)
		case "POST /v2/sandboxes/" + own + "/connect":
			connects.Add(1)
			paused.Store(false)
			_ = json.NewEncoder(w).Encode(sandboxWire{ID: own, GuestToken: "go-guest-marker", Domain: "e2b.app"})
		case "DELETE /sandboxes/" + own:
			deletions.Add(1)
			missing.Store(true)
			w.WriteHeader(http.StatusNoContent)
		case "POST /process.Process/Start":
			flag, frame, err := readFrame(r.Body)
			var request startProcess
			if err != nil || flag != 0 || json.Unmarshal(frame, &request) != nil || len(request.Process.Arguments) != 3 ||
				request.Process.Command != "/bin/bash" || request.Stdin || r.Header.Get("Connect-Timeout-Ms") == "" {
				t.Error("invalid process startup envelope")
			}
			w.Header().Set("Content-Type", connectJSON)
			writeFrame(w, 0, map[string]any{"event": map[string]any{"start": map[string]int{"pid": 123}}})
			if starts.Add(1) > 1 {
				return
			}
			writeFrame(w, 0, map[string]any{"event": map[string]any{"data": map[string][]byte{"stdout": []byte("go-output")}}})
			writeFrame(w, 0, map[string]any{"event": map[string]any{"data": map[string][]byte{"stderr": []byte("go-warning")}}})
			writeFrame(w, 0, map[string]any{"event": map[string]any{"end": map[string]any{"exitCode": 17, "error": "go-private-upstream-error"}}})
			writeFrame(w, 2, map[string]any{})
		case "POST /process.Process/SendSignal":
			var body struct {
				Process struct{ PID int }
				Signal  int
			}
			if json.NewDecoder(r.Body).Decode(&body) != nil || body.Process.PID != 123 || body.Signal != 9 {
				t.Error("truncated stream did not scope cleanup to its started process")
			}
			kills.Add(1)
			_, _ = io.WriteString(w, "{}")
		default:
			t.Error("unexpected sandbox operation")
			w.WriteHeader(http.StatusBadRequest)
		}
	}))
	defer server.Close()
	provider, err := New(Config{Scope: "go-fixture-team", APIKey: "go-api-marker", BaseURL: server.URL, GuestURL: server.URL,
		Template: "go-fixture-template", Lifetime: time.Minute, AllowOut: []string{"registry.npmjs.org"}})
	if err != nil {
		t.Fatal("test E2B provider could not initialize")
	}
	ctx := t.Context()
	if err := provider.Destroy(ctx, foreign); err != nil {
		t.Fatal("idempotent deletion did not preserve isolation for another scope")
	}
	if _, err := provider.Get(ctx, foreign); !errors.Is(err, codesandbox.ErrNotFound) {
		t.Fatal("provider accepted a sandbox belonging to a different scope")
	}
	if _, err := provider.Create(ctx, codesandbox.Create{ProjectID: "go-fixture-project", VolumeName: "go-foreign-volume", VolumeMountPath: "/workspace/data"}); !errors.Is(err, codesandbox.ErrInput) {
		t.Fatal("provider accepted a volume outside the configured scope")
	}
	sandbox, err := provider.Create(ctx, codesandbox.Create{ProjectID: "go-fixture-project",
		VolumeName: "go-fixture-team-volume", VolumeMountPath: "/workspace/data", Env: map[string]string{"GO_VERIFY": "go-fixture-value"}})
	if err != nil {
		t.Fatal("scoped sandbox fixture did not start")
	}
	pauser := sandbox.(codesandbox.Hibernator)
	pauseConflict.Store(true)
	if result, err := pauser.Hibernate(ctx); err == nil || result.ProcessesPreserved || paused.Load() {
		t.Fatal("a conflicting pause misreported success while the sandbox was still running")
	}
	pauseConflict.Store(false)
	if result, err := pauser.Hibernate(ctx); err != nil || !result.ProcessesPreserved || result.Mechanism != "pause" || result.Detail != "" {
		t.Fatal("hibernation did not report a preserved memory snapshot")
	}
	if result, err := pauser.Hibernate(ctx); err != nil || !result.ProcessesPreserved || result.Detail != "the sandbox was already paused" {
		t.Fatal("hibernation did not report an already paused sandbox without restarting it")
	}
	items, err := provider.List(ctx, codesandbox.Query{ProjectID: "go-fixture-project"})
	if err != nil || len(items) != 1 || items[0].Status != codesandbox.Sleeping || connects.Load() != 0 {
		t.Fatal("passive enumeration resumed a sandbox or exposed another scope")
	}
	resumed, err := sandbox.(codesandbox.Resumer).Resume(ctx)
	if err != nil || !resumed.ProcessesPreserved || resumed.Mechanism != "resume" || connects.Load() != 1 {
		t.Fatal("wake did not explicitly reconnect the sandbox")
	}
	result, err := sandbox.Exec(ctx, "go-fixture-command", codesandbox.ExecOptions{})
	if err != nil || result.ExitCode != 17 || result.Stdout != "go-output" || result.Stderr != "go-warning" {
		t.Fatal("complete process stream did not preserve the real exit and channels")
	}
	if _, err := sandbox.Exec(ctx, "go-fixture-command", codesandbox.ExecOptions{}); !errors.Is(err, codesandbox.ErrOutput) || kills.Load() != 1 {
		t.Fatal("truncated stream returned false success or skipped process cleanup")
	}
	if err := provider.Destroy(ctx, sandbox.ID()); err != nil || provider.Destroy(ctx, sandbox.ID()) != nil || deletions.Load() != 1 {
		t.Fatal("destroy was not idempotent within its scope")
	}
}

func TestE2BBondScopeAndSanitizedVendorFailure(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusForbidden)
		_, _ = io.WriteString(w, `{"message":"go-private-vendor-body"}`)
	}))
	defer server.Close()
	provider, err := New(Config{Scope: "go-registry-scope", APIKey: "go-api-marker", BaseURL: server.URL})
	if err != nil {
		t.Fatal("test E2B provider could not initialize")
	}
	var a, b bond.Registry
	if err := codesandbox.SetProvider(&a, "e2b", provider); err != nil {
		t.Fatal("could not register named sandbox provider")
	}
	if bound, err := codesandbox.RequireProvider(&a, "e2b"); err != nil || bound != provider ||
		!codesandbox.HasProvider(&a, "") || codesandbox.HasProvider(&b, "e2b") {
		t.Fatal("named provider registration did not preserve app scope")
	}
	if err := codesandbox.SetProvider(&a, "other", provider); err != nil {
		t.Fatal("could not register the second named provider")
	}
	if _, err := codesandbox.RequireProvider(&a, ""); !errors.Is(err, codesandbox.ErrNoProvider) {
		t.Fatal("an ambiguous default resolved silently")
	}
	if err := codesandbox.SetProvider(&b, "", provider); err != nil || !codesandbox.HasProvider(&b, "") {
		t.Fatal("default provider registration failed")
	}
	_, err = provider.Describe(context.Background(), "go-fixture-sandbox")
	var upstream *vendorwire.Failure
	if !errors.Is(err, codesandbox.ErrUpstream) || !errors.As(err, &upstream) || upstream.Status != http.StatusForbidden ||
		strings.Contains(err.Error(), "go-private-vendor-body") {
		t.Fatal("authorization failure was confused with absence or exposed its payload")
	}
}
