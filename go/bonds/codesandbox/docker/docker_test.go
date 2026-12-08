package docker

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/http/nethttp"
	"github.com/molecule-dev/molecule/go/core/codesandbox"
	"github.com/molecule-dev/molecule/go/internal/uuid"
)

func TestWorkspacePath(t *testing.T) {
	for _, input := range []string{"../outside", "/workspace/../outside", "/workspace-other/file", "/proc/self/environ", "sample\\etc", "name\x00suffix"} {
		if _, err := workspacePath(input, false); !errors.Is(err, codesandbox.ErrInput) {
			t.Errorf("path %q was accepted", input)
		}
	}
	if path, err := workspacePath("go-dir/./go-file", false); err != nil || path != "/workspace/go-dir/go-file" {
		t.Fatalf("relative path resolved to %q: %v", path, err)
	}
}

func TestEngineLifecycleContract(t *testing.T) {
	const scope = "go-sandbox-contract"
	id := strings.Repeat("a", 64)
	endpoint := "/containers/" + id
	var paused atomic.Bool
	deadline := time.Now().Add(time.Hour).UTC()
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch r.Method + " " + r.URL.Path {
		case "POST /containers/create":
			var requested struct {
				Labels     map[string]string
				User       string
				HostConfig struct {
					NetworkMode    string
					ReadonlyRootfs bool
					CapDrop        []string
					SecurityOpt    []string
					Binds          []string
				}
			}
			if json.NewDecoder(r.Body).Decode(&requested) != nil || !strings.HasPrefix(r.URL.Query().Get("name"), scope+"-sandbox-") ||
				requested.User != "65534:65534" || requested.Labels[labelScope] != scope || requested.HostConfig.NetworkMode != "none" ||
				!requested.HostConfig.ReadonlyRootfs || !slices.Equal(requested.HostConfig.CapDrop, []string{"ALL"}) ||
				!slices.Contains(requested.HostConfig.SecurityOpt, "no-new-privileges") || len(requested.HostConfig.Binds) != 0 {
				t.Error("Engine create request is missing the expected isolation")
				w.WriteHeader(http.StatusBadRequest)
				return
			}
			w.WriteHeader(http.StatusCreated)
			_ = json.NewEncoder(w).Encode(map[string]string{"Id": id})
		case "POST " + endpoint + "/start":
			w.WriteHeader(http.StatusNoContent)
		case "GET " + endpoint + "/json":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"Id": id, "State": map[string]bool{"Running": true, "Paused": paused.Load()},
				"Config": map[string]any{"Labels": map[string]string{labelScope: scope, labelProject: scope, labelDeadline: deadline.Format(time.RFC3339Nano)}},
			})
		case "POST " + endpoint + "/pause":
			paused.Store(true)
			w.WriteHeader(http.StatusNoContent)
		case "POST " + endpoint + "/unpause":
			paused.Store(false)
			w.WriteHeader(http.StatusNoContent)
		default:
			t.Errorf("unexpected Engine operation %s %s", r.Method, r.URL.Path)
			w.WriteHeader(http.StatusBadRequest)
		}
	}))
	t.Cleanup(server.Close)
	client, err := nethttp.New(nethttp.Config{BaseURL: server.URL})
	if err != nil {
		t.Fatal(err)
	}
	provider, err := New(Config{Scope: scope, Client: client})
	if err != nil {
		t.Fatal(err)
	}
	ctx := t.Context()
	handle, err := provider.Create(ctx, codesandbox.Create{ProjectID: scope})
	if err != nil {
		t.Fatal(err)
	}
	for range 2 {
		if err := handle.Sleep(ctx); err != nil {
			t.Fatal(err)
		}
	}
	desc, err := provider.Describe(ctx, handle.ID())
	if err != nil || desc.Status != codesandbox.Sleeping || !desc.EndsAt.Equal(deadline) {
		t.Fatalf("paused descriptor changed its lifetime or state: %+v, %v", desc, err)
	}
	for range 2 {
		if err := handle.Wake(ctx); err != nil {
			t.Fatal(err)
		}
	}
	desc, err = provider.Describe(ctx, handle.ID())
	if err != nil || desc.Status != codesandbox.Running || !desc.EndsAt.Equal(deadline) {
		t.Fatalf("resumed descriptor changed its lifetime or state: %+v, %v", desc, err)
	}
}

func TestLiveDockerSandbox(t *testing.T) {
	if os.Getenv("MOLECULE_TEST_DOCKER_SANDBOX") != "1" {
		t.Skip("set MOLECULE_TEST_DOCKER_SANDBOX=1 with a local Docker Engine and cached alpine:3.22")
	}
	scope := "go-docker-" + uuid.New()[:12]
	provider, err := New(Config{Scope: scope, BaseImage: "alpine:3.22"})
	if err != nil {
		t.Fatal(err)
	}
	ctx := t.Context()
	check := func(step string, err error) {
		t.Helper()
		if err != nil {
			t.Fatalf("%s: %v", step, err)
		}
	}
	if _, err := provider.Create(ctx, codesandbox.Create{ProjectID: scope, VolumeName: scope + "-missing"}); !errors.Is(err, codesandbox.ErrNotFound) {
		t.Fatal("provider accepted a missing volume")
	}
	handle, err := provider.Create(ctx, codesandbox.Create{ProjectID: scope, Env: map[string]string{"GO_FIXTURE": "go-sandbox"}, Labels: map[string]string{"sample": scope}})
	check("start disposable sandbox", err)
	t.Cleanup(func() {
		cleanup, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		if err := provider.Destroy(cleanup, handle.ID()); err != nil {
			t.Errorf("delete disposable sandbox: %v", err)
		}
	})
	current, err := provider.Describe(ctx, handle.ID())
	check("describe started sandbox", err)
	if current.ProjectID != scope || current.Status != codesandbox.Running || current.Labels["sample"] != scope ||
		!current.EndsAt.After(current.StartedAt) {
		t.Fatal("sandbox descriptor does not match the created workload")
	}
	list, err := provider.List(ctx, codesandbox.Query{ProjectID: scope, Status: codesandbox.Running})
	check("list sandbox by project and status", err)
	if len(list) != 1 || list[0].ID != handle.ID() {
		t.Fatal("scoped listing did not return the matching sandbox")
	}
	other, err := New(Config{Scope: scope + "-other", BaseImage: "alpine:3.22"})
	check("initialize independent scope", err)
	if _, err := other.Get(ctx, handle.ID()); !errors.Is(err, codesandbox.ErrNotFound) {
		t.Fatal("independent scope could inspect the sandbox")
	}
	check("independent idempotent destroy", other.Destroy(ctx, handle.ID()))
	_, err = provider.Get(ctx, handle.ID())
	check("owner can still inspect the sandbox", err)
	if _, err := handle.PreviewURL(8080); !errors.Is(err, codesandbox.ErrUnsupported) {
		t.Fatal("sandbox exposed a preview without an allowlist")
	}
	result, err := handle.Exec(ctx, `test "$(id -u)" = 65534 || exit 99; printf '%s:%s' "$GO_FIXTURE" "$GO_RUN"; printf 'go-stderr' >&2; exit 7`,
		codesandbox.ExecOptions{Environment: map[string]string{"GO_RUN": "go-exec"}})
	check("execute an unprivileged command", err)
	if result.Stdout != "go-sandbox:go-exec" || result.Stderr != "go-stderr" || result.ExitCode != 7 {
		t.Fatalf("unexpected command result %+v", result)
	}
	result, err = handle.Exec(ctx, "sleep 10", codesandbox.ExecOptions{Timeout: time.Second})
	check("bound an executing command", err)
	if result.ExitCode == 0 {
		t.Fatal("command outlived the guest timeout")
	}
	file := "go-dir/go-fixture.bin"
	binary := bytes.Repeat([]byte{0, 1, 255, 10, 0}, 20_000)
	check("store binary fixture", handle.WriteFile(ctx, file, binary))
	data, err := handle.ReadFile(ctx, file)
	check("read binary fixture", err)
	if !bytes.Equal(data, binary) {
		t.Fatal("guest file bytes changed")
	}
	entries, err := handle.ReadDir(ctx, "go-dir")
	check("list guest directory", err)
	if len(entries) != 1 || entries[0] != (codesandbox.DirEntry{Name: "go-fixture.bin", Size: int64(len(binary))}) {
		t.Fatalf("unexpected file entries %+v", entries)
	}
	t.Run("PauseAndResume", func(t *testing.T) {
		err := handle.Sleep(ctx)
		if errors.Is(err, codesandbox.ErrUnsupported) {
			t.Skip("the live Engine does not expose a cgroup freezer")
		}
		if err != nil {
			t.Fatal(err)
		}
		if err := handle.Sleep(ctx); err != nil {
			t.Fatal(err)
		}
		paused, err := provider.Describe(ctx, handle.ID())
		if err != nil || paused.Status != codesandbox.Sleeping {
			t.Fatal("passive inspection resumed the sandbox")
		}
		if _, err := handle.Exec(ctx, "true", codesandbox.ExecOptions{}); !errors.Is(err, codesandbox.ErrUnsupported) {
			t.Fatal("execution resumed a sleeping sandbox")
		}
		if err := handle.Wake(ctx); err != nil {
			t.Fatal(err)
		}
	})
	check("extend deadline", handle.KeepAlive(ctx, 2*time.Hour))
	current, err = provider.Describe(ctx, handle.ID())
	check("describe updated deadline", err)
	if current.Status != codesandbox.Running || time.Until(current.EndsAt) < 119*time.Minute {
		t.Fatal("wake or deadline extension was lost")
	}
	data, err = handle.ReadFile(ctx, file)
	check("read fixture after waking", err)
	if !bytes.Equal(data, binary) {
		t.Fatal("sandbox lost its file across pause and wake")
	}
	check("delete guest file", handle.DeleteFile(ctx, file))
	if _, err := handle.ReadFile(ctx, file); !errors.Is(err, codesandbox.ErrFileNotFound) {
		t.Fatal("guest did not distinguish a missing file")
	}
	check("delete disposable sandbox", provider.Destroy(ctx, handle.ID()))
	if _, err := provider.Describe(ctx, handle.ID()); !errors.Is(err, codesandbox.ErrNotFound) {
		t.Fatal("destroyed sandbox still exists")
	}
}
