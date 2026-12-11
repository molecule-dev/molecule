package e2b

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"sync/atomic"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/core/codesandbox"
)

func TestE2BCaptureWaitsOnlyForAffectedSandbox(t *testing.T) {
	const scope = "go-capture-team"
	const captured = "go-capture-in-progress"
	const independent = "go-capture-independent"
	const name = scope + "-checkpoint"
	requested, finish := make(chan struct{}), make(chan struct{})
	var guestReads atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.Method + " " + r.URL.Path {
		case "GET /sandboxes/" + captured, "GET /sandboxes/" + independent:
			id := r.URL.Path[len("/sandboxes/"):]
			_ = json.NewEncoder(w).Encode(sandboxWire{ID: id, State: "running",
				Metadata: map[string]string{scopeLabel: scope}})
		case "POST /sandboxes/" + captured + "/snapshots":
			close(requested)
			select {
			case <-r.Context().Done():
				return
			case <-finish:
			}
			_ = json.NewEncoder(w).Encode(snapshotWire{ID: "go-team/" + name + ":default"})
		case "GET /files":
			guestReads.Add(1)
			_, _ = w.Write([]byte("go-file"))
		default:
			t.Error("unexpected E2B capture fixture request")
			http.NotFound(w, r)
		}
	}))
	defer server.Close()
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	provider, err := New(Config{Scope: scope, APIKey: "go-capture-fixture", BaseURL: server.URL, GuestURL: server.URL})
	if err != nil {
		t.Fatal(err)
	}
	guest, err := provider.handle(sandboxWire{ID: captured, GuestToken: "go-capture-file-fixture"})
	if err != nil {
		t.Fatal(err)
	}
	capturedResult := make(chan error, 1)
	go func() {
		_, err := provider.CommitTemplate(ctx, codesandbox.CommitTemplateOptions{SandboxID: captured, TemplateID: name})
		capturedResult <- err
	}()
	select {
	case <-requested:
	case <-ctx.Done():
		t.Fatal("the snapshot did not reach the fixture")
	}

	brief, stop := context.WithTimeout(ctx, 60*time.Millisecond)
	defer stop()
	if _, err := guest.ReadFile(brief, "/tmp/go-probe"); !errors.Is(err, context.DeadlineExceeded) || guestReads.Load() != 0 {
		t.Fatal("a timed out file read issued a request during the snapshot")
	}
	if state, err := provider.Describe(ctx, independent); err != nil || state.Status != codesandbox.Running {
		t.Fatal("a snapshot blocked an independent sandbox")
	}

	close(finish)
	select {
	case err := <-capturedResult:
		if err != nil {
			t.Fatal("the snapshot did not finish")
		}
	case <-ctx.Done():
		t.Fatal("the snapshot did not release its waiters")
	}
	if data, err := guest.ReadFile(ctx, "/tmp/go-probe"); err != nil || string(data) != "go-file" || guestReads.Load() != 1 {
		t.Fatal("the same sandbox did not resume file access after the snapshot")
	}
}

func TestE2BScopedSnapshotProtocol(t *testing.T) {
	const scope = "go-snapshot-team"
	const source = "go-snapshot-source"
	const replacement = "go-snapshot-replacement"
	const name = scope + "-release"
	const ref = "go-team/" + name + ":default"
	const tagged = "go-team/" + name + ":v1"
	const foreign = "go-other-team-release"
	var calls, creates, deletes atomic.Int32
	var attached, unavailable, committed atomic.Bool
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		if r.Header.Get("X-API-Key") != "go-snapshot-fixture-api-key" || r.Header.Get("X-Access-Token") != "" {
			t.Error("snapshot operations used the wrong authorization scope")
		}
		switch r.Method + " " + r.URL.Path {
		case "GET /sandboxes/" + source:
			_ = json.NewEncoder(w).Encode(sandboxWire{ID: source, State: "running", Metadata: map[string]string{scopeLabel: scope},
				Mounts: []mount{{Name: scope + "-volume", Path: "/mnt/go-volume"}}})
		case "POST /v2/sandboxes":
			var input createWire
			if json.NewDecoder(r.Body).Decode(&input) != nil || input.Template != ref || input.Metadata[snapshotLabel] != name {
				t.Error("restoring a template did not preserve its alias in the sandbox metadata")
			}
			_ = json.NewEncoder(w).Encode(sandboxWire{ID: replacement, GuestToken: "go-snapshot-guest-marker"})
		case "GET /sandboxes/" + replacement:
			_ = json.NewEncoder(w).Encode(sandboxWire{ID: replacement, State: "running", Metadata: map[string]string{scopeLabel: scope}})
		case "DELETE /sandboxes/" + replacement:
			w.WriteHeader(http.StatusNoContent)
		case "POST /sandboxes/" + source + "/snapshots":
			var request struct {
				Name   string
				Memory bool
			}
			if json.NewDecoder(r.Body).Decode(&request) != nil || request.Name != name || !request.Memory {
				t.Error("snapshot creation did not bind the expected name and memory mode")
			}
			creates.Add(1)
			committed.Store(true)
			w.WriteHeader(http.StatusCreated)
			_ = json.NewEncoder(w).Encode(snapshotWire{ID: ref, Names: []string{ref}})
		case "GET /snapshots":
			if unavailable.Load() {
				w.WriteHeader(http.StatusForbidden)
				return
			}
			if r.URL.Query().Get("name") == "" && r.URL.Query().Get("nextToken") == "" {
				foreignRef := "go-other/" + foreign + ":default"
				w.Header().Set("X-Next-Token", "go-next-page")
				_ = json.NewEncoder(w).Encode([]snapshotWire{{ID: foreignRef, Names: []string{foreignRef}}})
				return
			}
			rows := []snapshotWire{}
			if committed.Load() {
				rows = append(rows, snapshotWire{ID: ref, Names: []string{tagged}})
			}
			_ = json.NewEncoder(w).Encode(rows)
		case "GET /v2/sandboxes":
			if r.URL.Query().Get("metadata") != "moleculeScope="+scope || r.URL.Query().Has("state") {
				t.Error("template usage did not inspect both running and paused sandboxes within its scope")
			}
			rows := []sandboxWire{{ID: "go-other-sandbox", State: "running", Alias: name, Metadata: map[string]string{scopeLabel: "go-other"}}}
			if attached.Load() {
				rows = append(rows, sandboxWire{ID: "go-restored", Alias: "go-team/" + name, State: "paused", Metadata: map[string]string{scopeLabel: scope}})
			}
			_ = json.NewEncoder(w).Encode(rows)
		case "DELETE /templates/" + ref:
			if r.URL.EscapedPath() != "/templates/go-team%2F"+name+":default" {
				t.Error("snapshot deletion changed the escaped template identity")
			}
			deletes.Add(1)
			committed.Store(false)
			w.WriteHeader(http.StatusNoContent)
		default:
			t.Error("snapshot management attempted an unexpected API request")
			w.WriteHeader(http.StatusBadRequest)
		}
	}))
	defer server.Close()
	provider, err := New(Config{Scope: scope, APIKey: "go-snapshot-fixture-api-key", BaseURL: server.URL})
	if err != nil {
		t.Fatal(err)
	}
	ctx := t.Context()
	if _, err := provider.CommitTemplate(ctx, codesandbox.CommitTemplateOptions{SandboxID: source, TemplateID: foreign}); !errors.Is(err, codesandbox.ErrInput) ||
		!errors.Is(provider.RemoveTemplate(ctx, foreign), codesandbox.ErrInput) || calls.Load() != 0 {
		t.Fatal("template mutation was allowed outside its configured scope")
	}
	options := codesandbox.CommitTemplateOptions{SandboxID: source, TemplateID: name, CapturePaths: []string{"/mnt/go-volume/data"}}
	if _, err := provider.CommitTemplate(ctx, options); !errors.Is(err, codesandbox.ErrUnsupported) || creates.Load() != 0 {
		t.Fatal("the snapshot would silently omit explicitly requested mounted data")
	}
	options.CapturePaths = []string{"/tmp/go-source"}
	options.Label = "go-template-fixture"
	created, err := provider.CommitTemplate(ctx, options)
	if err != nil || created.ID != name || created.Ref != ref || created.Label != options.Label || created.CreatedAt.IsZero() || !created.InUse || creates.Load() != 1 {
		t.Fatal("the created snapshot did not retain its scoped template reference")
	}
	rows, err := provider.ListTemplates(ctx, scope)
	if err != nil || len(rows) != 1 || rows[0].ID != name || rows[0].InUse || !rows[0].CreatedAt.IsZero() || rows[0].SizeBytes != nil {
		t.Fatal("template listing did not keep the scoped, paginated result")
	}
	attached.Store(true)
	if item, err := provider.GetTemplate(ctx, name); err != nil || item == nil || !item.InUse || !errors.Is(provider.RemoveTemplate(ctx, name), codesandbox.ErrTemplateInUse) || deletes.Load() != 0 {
		t.Fatal("template deletion ignored its paused consumer")
	}
	attached.Store(false)
	restored, err := provider.Create(ctx, codesandbox.Create{ProjectID: source, Template: ref, Ephemeral: true})
	if err != nil || restored.ID() != replacement || !errors.Is(provider.RemoveTemplate(ctx, name), codesandbox.ErrTemplateInUse) || deletes.Load() != 0 {
		t.Fatal("an acknowledged restore was ignored while the vendor inventory was catching up")
	}
	if err := provider.Destroy(ctx, replacement); err != nil {
		t.Fatal("could not destroy the tracked replacement")
	}
	if err := provider.RemoveTemplate(ctx, name); err != nil || provider.RemoveTemplate(ctx, name) != nil || deletes.Load() != 1 {
		t.Fatal("snapshot removal did not converge on the missing state")
	}
	unavailable.Store(true)
	if item, err := provider.GetTemplate(ctx, name); item != nil || !errors.Is(err, codesandbox.ErrUpstream) {
		t.Fatal("an unavailable template lookup was mistaken for a missing snapshot")
	}
}
