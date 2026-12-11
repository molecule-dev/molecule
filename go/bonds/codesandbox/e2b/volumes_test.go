package e2b

import (
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"sync/atomic"
	"testing"

	"github.com/molecule-dev/molecule/go/core/codesandbox"
)

func TestE2BScopedVolumes(t *testing.T) {
	const scope = "go-volume-team"
	const workspace = scope + "-workspace"
	const attached = scope + "-attached"
	const unused = scope + "-unused"
	const other = "go-other-team-workspace"
	var calls, creates, removals atomic.Int32
	var created, removed, unavailable atomic.Bool
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		if r.Header.Get("X-API-Key") != "go-volume-fixture-api-key" || r.Header.Get("X-Access-Token") != "" {
			t.Error("volume operations used the wrong authorization scope")
		}
		switch r.Method + " " + r.URL.Path {
		case "GET /volumes":
			if unavailable.Load() {
				w.WriteHeader(http.StatusForbidden)
				return
			}
			volumes := []volumeWire{{Name: attached, ID: "go-attached-id"}, {Name: other, ID: "go-foreign-id"}}
			if !removed.Load() {
				volumes = append(volumes, volumeWire{Name: unused, ID: "go-unused-id"})
			}
			if created.Load() {
				volumes = append(volumes, volumeWire{Name: workspace, ID: "go-workspace-id"})
			}
			_ = json.NewEncoder(w).Encode(volumes)
		case "POST /volumes":
			var body struct{ Name string }
			if json.NewDecoder(r.Body).Decode(&body) != nil || body.Name != workspace {
				t.Error("the create request did not use the scoped volume name")
			}
			creates.Add(1)
			// Another request completed first while the original lookup was empty.
			created.Store(true)
			w.WriteHeader(http.StatusConflict)
		case "GET /v2/sandboxes":
			if r.URL.Query().Get("metadata") != "moleculeScope="+scope || r.URL.Query().Has("state") {
				t.Error("volume listing did not inspect running and paused sandboxes in its own scope")
			}
			var sandboxes []sandboxWire
			if r.URL.Query().Get("nextToken") == "" {
				w.Header().Set("X-Next-Token", "go-next-page")
				sandboxes = []sandboxWire{{ID: "go-running", State: "running", Metadata: map[string]string{scopeLabel: scope},
					Mounts: []mount{{Name: workspace}}}}
			} else {
				sandboxes = []sandboxWire{
					{ID: "go-paused", State: "paused", Metadata: map[string]string{scopeLabel: scope}, Mounts: []mount{{Name: workspace}, {Name: attached}}},
					{ID: "go-foreign", State: "running", Metadata: map[string]string{scopeLabel: "go-other-team"}, Mounts: []mount{{Name: other}}},
				}
			}
			_ = json.NewEncoder(w).Encode(sandboxes)
		case "DELETE /volumes/go-unused-id":
			removals.Add(1)
			removed.Store(true)
			w.WriteHeader(http.StatusNotFound)
		default:
			t.Error("volume management attempted an unexpected control-plane request")
			w.WriteHeader(http.StatusBadRequest)
		}
	}))
	defer server.Close()
	provider, err := New(Config{Scope: scope, APIKey: "go-volume-fixture-api-key", BaseURL: server.URL})
	if err != nil {
		t.Fatal(err)
	}
	ctx := t.Context()
	if !errors.Is(provider.CreateVolume(ctx, other), codesandbox.ErrInput) ||
		!errors.Is(provider.RemoveVolume(ctx, other), codesandbox.ErrInput) || calls.Load() != 0 {
		t.Fatal("a volume operation escaped its configured scope")
	}
	if err := provider.CreateVolume(ctx, workspace); err != nil || provider.CreateVolume(ctx, workspace) != nil || creates.Load() != 1 {
		t.Fatal("the provider could not recover an idempotent create after a race")
	}
	if found, err := provider.VolumeExists(ctx, workspace); err != nil || !found {
		t.Fatal("the successfully created volume could not be found")
	}
	yes := true
	volumes, err := provider.ListVolumes(ctx, codesandbox.ListVolumesOptions{Attached: &yes})
	if err != nil || len(volumes) != 2 || volumes[0].Name != attached || volumes[1].Name != workspace ||
		!volumes[0].Attached || volumes[0].CreatedAt != nil || volumes[0].SizeBytes != nil {
		t.Fatal("the volume listing lost scoped attachment data or invented unavailable fields")
	}
	volumes, err = provider.ListVolumes(ctx, codesandbox.ListVolumesOptions{NamePrefix: unused})
	if err != nil || len(volumes) != 1 || volumes[0].Name != unused || volumes[0].Attached {
		t.Fatal("the volume name filter failed or included attachment data from a different scope")
	}
	if err := provider.RemoveVolume(ctx, unused); err != nil || provider.RemoveVolume(ctx, unused) != nil || removals.Load() != 1 {
		t.Fatal("repeat removal did not preserve the desired missing state")
	}
	unavailable.Store(true)
	if found, err := provider.VolumeExists(ctx, workspace); found || !errors.Is(err, codesandbox.ErrUpstream) {
		t.Fatal("an unreadable vendor response was mistaken for a missing volume")
	}
}
