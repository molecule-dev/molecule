package stagingstate

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"

	"github.com/molecule-dev/molecule/go/core/staging"
)

func TestStagingSlugContract(t *testing.T) {
	for branch, want := range map[string]string{"refs/heads/main": "main", "feature/user-login": "feature-user-login", "fix/CAPS-and_Under": "fix-caps-and-under",
		"-----Feature---Go---AI.1------": "feature-go-ai-1", "✨✨": "", "Go-Feature-Subtask": "go-feature-subtask"} {
		if got := staging.BranchToSlug(branch); got != want {
			t.Fatalf("branch %q yielded %q instead of %q", branch, got, want)
		}
	}
	if got := staging.BranchToSlug("go-template-working", 12); got != "go-template" {
		t.Fatal("a truncated branch slug retained its trailing separator")
	}
}

func TestStagingStateContract(t *testing.T) {
	project := t.TempDir()
	store, err := Open(project)
	if err != nil {
		t.Fatal(err)
	}
	ctx := t.Context()
	path := Path(project)
	empty, err := store.Load(ctx)
	if err != nil || empty.Version != 1 || empty.Environments == nil || len(empty.Environments) != 0 || path != filepath.Join(project, ".molecule", "staging.json") {
		t.Fatal("missing project state did not preserve the cold-start contract")
	}
	if err := os.Mkdir(filepath.Dir(path), 0700); err != nil {
		t.Fatal(err)
	}
	legacy := `{"version":1,"environments":{"go-existing":{"slug":"go-existing","branch":"go-existing","driver":"docker-compose","createdAt":"2026-01-01T00:00:00.000Z","updatedAt":"2026-01-01T00:00:00.000Z","urls":{"app":"http://localhost:38001"},"ports":{"api":38000,"app":38001,"db":38002},"status":"running","driverMeta":{"driver":true}}}}`
	if err := os.WriteFile(path, []byte(legacy), 0600); err != nil {
		t.Fatal(err)
	}
	value, found, err := store.Get(ctx, "go-existing")
	if err != nil || !found || value.Status != Running || value.Ports.DB != 38002 || value.URLs.App != "http://localhost:38001" || string(value.DriverMeta["driver"]) != "true" {
		t.Fatal("state failed to load existing TypeScript records")
	}
	limits := staging.PortRange{Start: 38000, End: 38008}
	ports, err := store.Allocate(ctx, limits)
	if err != nil || ports != (Ports{38003, 38004, 38005}) {
		t.Fatal("port allocation selected an occupied address")
	}
	newRecord := Record{Slug: "go-next", Branch: "go-next", Driver: "docker-compose", CreatedAt: "2026-02-01T00:00:00.000Z", Status: Creating}
	if reserved, err := store.Reserve(ctx, newRecord, limits); err != nil || reserved.Ports != ports {
		t.Fatal("atomic reservation did not persist the allocated addresses")
	}
	if duplicate, err := store.Reserve(ctx, newRecord, limits); err != nil || duplicate.Ports != ports {
		t.Fatal("a redeploy lost its previously reserved ports")
	}
	conflicting := newRecord
	conflicting.Branch = "go-other-branch"
	if _, err := store.Reserve(ctx, conflicting, limits); !errors.Is(err, ErrEnvironmentConflict) {
		t.Fatal("branch slug collisions could reuse an unrelated environment")
	}
	other := Record{Slug: "go-other", Branch: "go-other", Driver: "docker-compose", Ports: ports}
	if err := store.Add(ctx, other); !errors.Is(err, ErrPort) {
		t.Fatal("a direct save silently duplicated a port binding")
	}
	if records, err := store.List(ctx); err != nil || len(records) != 2 || records[0].Slug != "go-existing" {
		t.Fatal("deployment list lost records or ordering")
	}
	if err := store.Remove(ctx, "go-existing"); err != nil {
		t.Fatal("could not remove a staging record")
	}
	if _, found, err := store.Get(ctx, "go-existing"); err != nil || found {
		t.Fatal("removed staging record was still present")
	}
	current, err := os.ReadFile(path)
	if err != nil || !json.Valid(current) || !strings.HasSuffix(string(current), "\n") {
		t.Fatal("new staging state was not readable by the TypeScript loader")
	}
	if err := os.WriteFile(path, []byte("{malformed"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := store.Add(ctx, other); !errors.Is(err, ErrState) {
		t.Fatal("an invalid state file was silently replaced by a new environment")
	}
}

func TestStagingReservationsAreExclusive(t *testing.T) {
	project := t.TempDir()
	first, _ := Open(project)
	second, _ := Open(project)
	limits := staging.PortRange{Start: 38000, End: 38023}
	var workers sync.WaitGroup
	for i := range 8 {
		workers.Go(func() {
			store := []*Store{first, second}[i%2]
			slug := "go-" + string(rune('a'+i))
			if _, err := store.Reserve(t.Context(), Record{Slug: slug, Branch: slug, Driver: "docker-compose"}, limits); err != nil {
				t.Errorf("reserve failed for %s: %v", slug, err)
			}
		})
	}
	workers.Wait()
	state, err := first.Load(t.Context())
	if err != nil || len(state.Environments) != 8 || validatePorts(state.Environments) != nil {
		t.Fatal("parallel CLI instances lost a reservation or reused a port")
	}
	if _, err := second.Allocate(t.Context(), limits); err == nil {
		t.Fatal("an exhausted port range produced a port reservation")
	}
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	if err := second.Remove(ctx, "go-a"); !errors.Is(err, context.Canceled) {
		t.Fatal("cancellation did not abort the state update")
	}
}
