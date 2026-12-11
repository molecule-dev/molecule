package docker

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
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

func TestDescriptorReportsObservedSandboxState(t *testing.T) {
	provider, err := New(Config{Scope: "go-descriptor", PreviewPorts: []int{8080}})
	if err != nil {
		t.Fatal(err)
	}
	created := time.Date(2026, 12, 9, 0, 0, 0, 0, time.UTC)
	state := inspection{Created: created}
	state.Config.Image = "go-fixture-image"
	state.NetworkSettings.Ports = map[string][]struct{ HostIP, HostPort string }{
		"8080/tcp": {{"127.0.0.1", "18080"}, {"0.0.0.0", "18081"}, {"127.0.0.1", "not-a-port"}},
		"8081/tcp": {{"127.0.0.1", "18082"}},
	}
	idle := provider.descriptor(state)
	if idle.CreatedAt != created || !idle.StartedAt.IsZero() || idle.TemplateRef != "go-fixture-image" || len(idle.Ports) != 0 {
		t.Fatal("descriptor lost creation metadata or reported an unstarted sandbox as reachable")
	}
	state.State.Running = true
	state.State.StartedAt = created.Add(time.Second)
	active := provider.descriptor(state)
	want := []codesandbox.PortMapping{{SandboxPort: 8080, Host: "127.0.0.1", Port: 18080}}
	if active.StartedAt != state.State.StartedAt || !slices.Equal(active.Ports, want) {
		t.Fatal("descriptor exposed a transport outside the configured loopback preview")
	}
	state.State.Paused = true
	if paused := provider.descriptor(state); len(paused.Ports) != 0 {
		t.Fatal("a paused sandbox reported active preview mappings")
	}
}

func TestEngineLifecycleContract(t *testing.T) {
	const scope = "go-sandbox-contract"
	id := strings.Repeat("a", 64)
	endpoint := "/containers/" + id
	var paused atomic.Bool
	var running atomic.Bool
	var freezer atomic.Bool
	var workspaceVolume atomic.Bool
	var starts, stops atomic.Int32
	var limitsSupported atomic.Bool
	var updates atomic.Int32
	limitsSupported.Store(true)
	freezer.Store(true)
	deadline := time.Now().Add(time.Hour).UTC()
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch r.Method + " " + r.URL.Path {
		case "GET /info":
			supported := limitsSupported.Load()
			_ = json.NewEncoder(w).Encode(map[string]bool{
				"CpuCfsPeriod": supported, "CpuCfsQuota": supported, "MemoryLimit": supported, "SwapLimit": supported, "PidsLimit": supported,
			})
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
					NanoCPUs       int64
					Memory         int64
					MemorySwap     int64
					PIDsLimit      int64
				}
			}
			if json.NewDecoder(r.Body).Decode(&requested) != nil || !strings.HasPrefix(r.URL.Query().Get("name"), scope+"-sandbox-") ||
				requested.User != "65534:65534" || requested.Labels[labelScope] != scope || requested.HostConfig.NetworkMode != "none" ||
				!requested.HostConfig.ReadonlyRootfs || requested.HostConfig.NanoCPUs != 500_000_000 || requested.HostConfig.Memory != 128<<20 ||
				requested.HostConfig.MemorySwap != 128<<21 || requested.HostConfig.PIDsLimit != 64 || !slices.Equal(requested.HostConfig.CapDrop, []string{"ALL"}) ||
				!slices.Contains(requested.HostConfig.SecurityOpt, "no-new-privileges") || len(requested.HostConfig.Binds) != 0 {
				t.Error("Engine create request is missing the expected isolation")
				w.WriteHeader(http.StatusBadRequest)
				return
			}
			w.WriteHeader(http.StatusCreated)
			_ = json.NewEncoder(w).Encode(map[string]string{"Id": id})
		case "POST " + endpoint + "/start":
			starts.Add(1)
			running.Store(true)
			w.WriteHeader(http.StatusNoContent)
		case "GET " + endpoint + "/json":
			labels := map[string]string{labelScope: scope, labelProject: scope, labelDeadline: deadline.Format(time.RFC3339Nano)}
			var mounts []inspectedMount
			if workspaceVolume.Load() {
				labels[labelVolume] = "go-fixture-workspace"
				mounts = []inspectedMount{{"volume", "go-fixture-workspace", "/workspace"}}
			}
			_ = json.NewEncoder(w).Encode(map[string]any{
				"Id": id, "State": map[string]any{"Running": running.Load(), "Paused": paused.Load(),
					"StartedAt": deadline.Add(time.Duration(starts.Load()) * time.Second)},
				"Config": map[string]any{"Labels": labels}, "Mounts": mounts,
			})
		case "POST " + endpoint + "/update":
			var requested map[string]int64
			if json.NewDecoder(r.Body).Decode(&requested) != nil || len(requested) != 4 || requested["NanoCpus"] != 250_000_000 ||
				requested["Memory"] != 96<<20 || requested["MemorySwap"] != 96<<21 || requested["PidsLimit"] != 32 {
				t.Error("Engine update did not preserve the requested resources and swap policy")
				w.WriteHeader(http.StatusBadRequest)
				return
			}
			updates.Add(1)
			_, _ = w.Write([]byte(`{"Warnings":[]}`))
		case "POST " + endpoint + "/pause":
			if !freezer.Load() {
				w.WriteHeader(http.StatusInternalServerError)
				_, _ = w.Write([]byte(`{"message":"freezer not supported"}`))
				return
			}
			paused.Store(true)
			w.WriteHeader(http.StatusNoContent)
		case "POST " + endpoint + "/stop":
			stops.Add(1)
			running.Store(false)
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
	requested := codesandbox.Create{ProjectID: scope, Resources: codesandbox.ResourceLimits{CPU: .5, MemoryMB: 128, PIDsLimit: 64}}
	handle, err := provider.Create(ctx, requested)
	if err != nil {
		t.Fatal(err)
	}
	adjuster := handle.(codesandbox.ResourceAdjuster)
	adjusted := codesandbox.ResourceLimits{CPU: .25, MemoryMB: 96, PIDsLimit: 32}
	if err := adjuster.SetResources(ctx, adjusted); err != nil || updates.Load() != 1 {
		t.Fatalf("supported adjustment failed: %v", err)
	}
	limitsSupported.Store(false)
	if err := adjuster.SetResources(ctx, adjusted); !errors.Is(err, codesandbox.ErrUnsupported) || updates.Load() != 1 {
		t.Fatalf("unsupported update reached the engine: %v", err)
	}
	if _, err := provider.Create(ctx, requested); !errors.Is(err, codesandbox.ErrUnsupported) {
		t.Fatalf("unsupported create reached the engine: %v", err)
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
	hibernator := handle.(codesandbox.Hibernator)
	resumer := handle.(codesandbox.Resumer)
	if outcome, err := hibernator.Hibernate(ctx); err != nil || !outcome.ProcessesPreserved || outcome.Mechanism != "pause" {
		t.Fatalf("pause did not report process preservation: %+v, %v", outcome, err)
	}
	if outcome, err := resumer.Resume(ctx); err != nil || !outcome.ProcessesPreserved || outcome.Mechanism != "unpause" {
		t.Fatalf("resume did not report the same Docker process tree: %+v, %v", outcome, err)
	}
	freezer.Store(false)
	if _, err := hibernator.Hibernate(ctx); !errors.Is(err, codesandbox.ErrUnsupported) || stops.Load() != 0 || !running.Load() {
		t.Fatal("the stop fallback could discard the ephemeral workspace")
	}
	workspaceVolume.Store(true)
	if outcome, err := hibernator.Hibernate(ctx); err != nil || outcome.ProcessesPreserved || outcome.Mechanism != "stop" || stops.Load() != 1 {
		t.Fatalf("persistent stop did not report a process restart: %+v, %v", outcome, err)
	}
	if outcome, err := resumer.Resume(ctx); err != nil || outcome.ProcessesPreserved || outcome.Mechanism != "start" || starts.Load() != 2 {
		t.Fatalf("stopped sandbox incorrectly reported process recovery: %+v, %v", outcome, err)
	}
}

func TestLiveDockerSandbox(t *testing.T) {
	if os.Getenv("MOLECULE_TEST_DOCKER_SANDBOX") != "1" {
		t.Skip("set MOLECULE_TEST_DOCKER_SANDBOX=1 with a local Docker Engine and the pinned Alpine image")
	}
	scope := "go-docker-" + uuid.New()[:12]
	provider, err := New(Config{Scope: scope, BaseImage: volumeInitImage})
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
	resources := codesandbox.ResourceLimits{CPU: .5, MemoryMB: 128, PIDsLimit: 64}
	requested := codesandbox.Create{ProjectID: scope, Env: map[string]string{"GO_FIXTURE": "go-sandbox"}, Labels: map[string]string{"sample": scope},
		Command:       []string{"/bin/sh", "-c", `printf '%s' "$1" > /workspace/go-boot-proof; exec /bin/sleep 180`, "go-main", "go argv proof"},
		RestartPolicy: codesandbox.RestartOnFailure}
	resourceSupport := provider.checkResourceSupport(ctx, resources)
	if errors.Is(resourceSupport, codesandbox.ErrUnsupported) {
		unsupported := requested
		unsupported.Resources = resources
		if _, err := provider.Create(ctx, unsupported); !errors.Is(err, codesandbox.ErrUnsupported) {
			t.Fatalf("unsupported create reached the engine: %v", err)
		}
	} else {
		check("check engine resource support", resourceSupport)
		requested.Resources = resources
	}
	handle, err := provider.Create(ctx, requested)
	check("start disposable sandbox", err)
	t.Cleanup(func() {
		cleanup, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		if err := provider.Destroy(cleanup, handle.ID()); err != nil {
			t.Errorf("delete disposable sandbox: %v", err)
		}
	})
	adjuster, ok := handle.(codesandbox.ResourceAdjuster)
	if !ok {
		t.Fatal("Docker did not expose typed resource adjustment")
	}
	started, err := provider.inspect(ctx, handle.ID())
	check("inspect command restart policy", err)
	if started.HostConfig.RestartPolicy.Name != string(codesandbox.RestartOnFailure) {
		t.Fatal("Docker did not apply the startup restart policy")
	}
	if err := adjuster.SetResources(ctx, codesandbox.ResourceLimits{CPU: 4}); !errors.Is(err, codesandbox.ErrInput) {
		t.Fatal("resource adjustment exceeded the configured maximum")
	}
	if err := adjuster.SetResources(ctx, codesandbox.ResourceLimits{DiskMB: 500}); !errors.Is(err, codesandbox.ErrUnsupported) {
		t.Fatal("the provider claimed an unavailable disk limit")
	}
	adjusted := codesandbox.ResourceLimits{CPU: .25, MemoryMB: 96, PIDsLimit: 32}
	if errors.Is(resourceSupport, codesandbox.ErrUnsupported) {
		if err := adjuster.SetResources(ctx, adjusted); !errors.Is(err, codesandbox.ErrUnsupported) {
			t.Fatalf("unsupported update reached the engine: %v", err)
		}
	} else {
		inspected, err := provider.inspect(ctx, handle.ID())
		check("inspect initial engine limits", err)
		if before := inspected.HostConfig; before.NanoCPUs != 500_000_000 || before.Memory != 128<<20 || before.PIDsLimit != 64 {
			t.Fatal("engine did not retain the initial resource limits")
		}
		check("adjust isolated engine resources", adjuster.SetResources(ctx, adjusted))
		inspected, err = provider.inspect(ctx, handle.ID())
		check("read updated engine limits", err)
		if after := inspected.HostConfig; after.NanoCPUs != 250_000_000 || after.Memory != 96<<20 || after.PIDsLimit != 32 {
			t.Fatal("the requested resource change was not retained on the engine")
		}
	}
	current, err := provider.Describe(ctx, handle.ID())
	check("describe started sandbox", err)
	if current.ProjectID != scope || current.Status != codesandbox.Running || current.Labels["sample"] != scope ||
		!current.EndsAt.After(current.StartedAt) {
		t.Fatal("sandbox descriptor does not match the created workload")
	}
	list, err := provider.List(ctx, codesandbox.Query{ProjectID: scope, Statuses: []codesandbox.Status{codesandbox.Running},
		Labels: map[string]string{"sample": scope}})
	check("list sandbox by project and status", err)
	if len(list) != 1 || list[0].ID != handle.ID() {
		t.Fatal("scoped listing did not return the matching sandbox")
	}
	excluded, err := provider.List(ctx, codesandbox.Query{ProjectID: scope, Labels: map[string]string{"sample": scope + "-other"}})
	if err != nil || len(excluded) != 0 {
		t.Fatal("a sandbox with a different label matched the scoped listing")
	}
	other, err := New(Config{Scope: scope + "-other", BaseImage: volumeInitImage})
	check("initialize independent scope", err)
	if _, err := other.Get(ctx, handle.ID()); !errors.Is(err, codesandbox.ErrNotFound) {
		t.Fatal("independent scope could inspect the sandbox")
	}
	foreign := &sandbox{provider: other, id: handle.ID()}
	if err := foreign.SetResources(ctx, codesandbox.ResourceLimits{MemoryMB: 64}); !errors.Is(err, codesandbox.ErrNotFound) {
		t.Fatal("independent scope could adjust another sandbox's resource limits")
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
	startup, err := handle.ReadFile(ctx, "go-boot-proof")
	if err != nil || string(startup) != "go argv proof" {
		t.Fatal("Docker did not run the configured startup argument vector")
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
	link, err := handle.Exec(ctx, "ln -s go-fixture.bin go-dir/go-link", codesandbox.ExecOptions{})
	if err != nil || link.ExitCode != 0 {
		t.Fatal("could not create the workspace link fixture")
	}
	entries, err = handle.ReadDir(ctx, "go-dir")
	if err != nil || len(entries) != 2 || entries[1].Name != "go-link" || entries[1].SymlinkTarget == nil || *entries[1].SymlinkTarget != "go-fixture.bin" {
		t.Fatal("workspace listing did not preserve its symbolic link target")
	}
	if reader, err := provider.ReadOnly(ctx, handle.ID()); err != nil || reader != nil {
		t.Fatal("the Docker archive advertised a passive reader for a tmpfs workspace")
	}
	if reader, err := other.ReadOnly(ctx, handle.ID()); err != nil || reader != nil {
		t.Fatal("another scope received a passive reader")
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
		if reader, err := provider.ReadOnly(ctx, handle.ID()); err != nil || reader != nil {
			t.Fatal("a paused Docker sandbox returned a new passive reader")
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

func TestLiveDockerPreviewDescriptor(t *testing.T) {
	if os.Getenv("MOLECULE_TEST_DOCKER_SANDBOX") != "1" {
		t.Skip("set MOLECULE_TEST_DOCKER_SANDBOX=1 with a local Docker Engine and the pinned Alpine image")
	}
	const guest = 18080
	scope := "go-docker-ports-" + uuid.New()[:12]
	provider, err := New(Config{Scope: scope, BaseImage: volumeInitImage, PreviewPorts: []int{guest}})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		cleanup, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		if err := provider.RemovePreviewNetwork(cleanup); err != nil && !errors.Is(err, codesandbox.ErrNotFound) {
			t.Error("could not remove the fixture preview network")
		}
	})
	handle, err := provider.Create(t.Context(), codesandbox.Create{ProjectID: scope})
	if err != nil {
		t.Fatalf("could not create a loopback-only Docker preview sandbox: %v", err)
	}
	t.Cleanup(func() {
		cleanup, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		if err := provider.Destroy(cleanup, handle.ID()); err != nil {
			t.Error("could not remove the scoped preview sandbox")
		}
	})
	observed, err := provider.Describe(t.Context(), handle.ID())
	if err != nil || observed.CreatedAt.IsZero() || observed.StartedAt.IsZero() || observed.TemplateRef != volumeInitImage {
		t.Fatal("the Docker descriptor did not report the actual startup metadata")
	}
	daemon, err := provider.inspect(t.Context(), handle.ID())
	if err != nil {
		t.Fatal(err)
	}
	if len(daemon.NetworkSettings.Ports[fmt.Sprintf("%d/tcp", guest)]) == 0 {
		if _, err := handle.PreviewURL(guest); len(observed.Ports) != 0 || !errors.Is(err, codesandbox.ErrUnsupported) {
			t.Fatal("the provider advertised a preview the Docker Engine did not publish")
		}
		t.Log("the local Engine reports no published port on the isolated bridge")
		return
	}
	if len(observed.Ports) != 1 || observed.Ports[0].SandboxPort != guest || observed.Ports[0].Host != "127.0.0.1" {
		t.Fatal("the Docker descriptor did not report the actual loopback preview")
	}
	address, err := handle.PreviewURL(guest)
	if err != nil || address != fmt.Sprintf("http://127.0.0.1:%d", observed.Ports[0].Port) {
		t.Fatal("the preview URL did not match the observed Docker host port")
	}
	ctx, cancel := context.WithTimeout(t.Context(), 6*time.Second)
	defer cancel()
	closed := make(chan error, 1)
	go func() {
		command := fmt.Sprintf("busybox nc -l -p %d -e /bin/cat", guest)
		result, err := handle.Exec(ctx, command, codesandbox.ExecOptions{})
		if err == nil && result.ExitCode != 0 {
			err = errors.New("fixture echo server exited unsuccessfully")
		}
		closed <- err
	}()
	var connection net.Conn
	for connection == nil {
		connection, err = new(net.Dialer).DialContext(ctx, "tcp", strings.TrimPrefix(address, "http://"))
		if err != nil {
			select {
			case err := <-closed:
				t.Fatalf("the sandbox fixture stopped before its preview was reachable: %v", err)
			case <-ctx.Done():
				t.Fatal("could not reach the guest through its observed Docker port")
			case <-time.After(25 * time.Millisecond):
			}
		}
	}
	defer connection.Close()
	const payload = "go-live-preview"
	reply := make([]byte, len(payload))
	if err := connection.SetDeadline(time.Now().Add(2 * time.Second)); err != nil {
		t.Fatal(err)
	}
	if _, err := io.WriteString(connection, payload); err != nil {
		t.Fatal("could not send the loopback fixture payload")
	}
	if _, err := io.ReadFull(connection, reply); err != nil || string(reply) != payload {
		t.Fatal("the observed Docker port did not reach the fixture workload")
	}
}
