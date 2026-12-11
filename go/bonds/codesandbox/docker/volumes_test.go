package docker

import (
	"archive/tar"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"sync/atomic"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/http/nethttp"
	"github.com/molecule-dev/molecule/go/core/codesandbox"
	"github.com/molecule-dev/molecule/go/internal/uuid"
)

func TestVolumeEnumerationContract(t *testing.T) {
	const scope = "go-volume-contract"
	var primaryBroken atomic.Bool
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var filter map[string][]string
		if r.Method != http.MethodGet || r.URL.Path != "/volumes" || json.Unmarshal([]byte(r.URL.Query().Get("filters")), &filter) != nil ||
			len(filter["label"]) != 1 || filter["label"][0] != labelScope+"="+scope {
			t.Error("incorrect volume list request")
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		if len(filter["dangling"]) != 0 {
			w.WriteHeader(http.StatusServiceUnavailable)
			return
		}
		if primaryBroken.Load() {
			_, _ = w.Write([]byte(`{}`))
			return
		}
		labels := map[string]string{labelScope: scope}
		_ = json.NewEncoder(w).Encode(map[string]any{"Volumes": []localVolume{
			{Name: scope + "-data", Driver: "local", Labels: labels, CreatedAt: "2026-01-01T00:00:00Z"},
			{Name: scope + "-mount", Driver: "local", Labels: labels, Options: map[string]string{"type": "nfs"}},
			{Name: scope + "-foreign", Driver: "local", Labels: map[string]string{labelScope: "go-foreign"}},
		}})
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
	listed, err := provider.ListVolumes(t.Context(), codesandbox.ListVolumesOptions{NamePrefix: scope})
	if err != nil || len(listed) != 1 || !listed[0].Attached || listed[0].CreatedAt == nil || listed[0].SizeBytes != nil {
		t.Fatalf("attachment uncertainty was not handled safely: %+v, %v", listed, err)
	}
	detached := false
	listed, err = provider.ListVolumes(t.Context(), codesandbox.ListVolumesOptions{Attached: &detached})
	if err != nil || len(listed) != 0 {
		t.Fatalf("unverified volume was reported as detachable: %+v, %v", listed, err)
	}
	primaryBroken.Store(true)
	if _, err := provider.ListVolumes(t.Context(), codesandbox.ListVolumesOptions{}); !errors.Is(err, codesandbox.ErrOutput) {
		t.Fatalf("malformed primary listing was reported as empty: %v", err)
	}
}

func TestLiveDockerVolumes(t *testing.T) {
	if os.Getenv("MOLECULE_TEST_DOCKER_SANDBOX") != "1" {
		t.Skip("set MOLECULE_TEST_DOCKER_SANDBOX=1 with a Docker Engine and cached managed volume image")
	}
	scope := "go-volume-" + uuid.New()[:12]
	name := scope + "-data"
	provider, err := New(Config{Scope: scope, BaseImage: volumeInitImage})
	if err != nil {
		t.Fatal(err)
	}
	ctx := t.Context()
	t.Cleanup(func() {
		cleanup, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		if err := provider.RemoveVolume(cleanup, name); err != nil {
			t.Errorf("remove owned test volume: %v", err)
		}
	})
	for range 2 {
		if err := provider.CreateVolume(ctx, name); err != nil {
			t.Fatalf("provision owned volume: %v", err)
		}
	}
	exists, err := provider.VolumeExists(ctx, name)
	if err != nil || !exists {
		t.Fatalf("confirm owned volume: %v", err)
	}
	other, err := New(Config{Scope: scope + "-other", BaseImage: volumeInitImage})
	if err != nil {
		t.Fatal(err)
	}
	if exists, err := other.VolumeExists(ctx, name); err != nil || exists {
		t.Fatalf("separate scope observed volume: %v", err)
	}
	if err := other.RemoveVolume(ctx, name); err != nil {
		t.Fatalf("independent removal was not idempotent: %v", err)
	}
	assertAttachment := func(t *testing.T, want bool) {
		t.Helper()
		listed, err := provider.ListVolumes(ctx, codesandbox.ListVolumesOptions{NamePrefix: scope, Attached: &want})
		if err != nil || len(listed) != 1 || listed[0].Name != name || listed[0].Attached != want || listed[0].CreatedAt == nil || listed[0].SizeBytes != nil {
			t.Fatalf("list owned volume with expected attachment %t: %+v, %v", want, listed, err)
		}
	}
	create := func() codesandbox.Sandbox {
		t.Helper()
		handle, err := provider.Create(ctx, codesandbox.Create{ProjectID: scope, VolumeName: name, VolumeMountPath: "/workspace"})
		if err != nil {
			t.Fatalf("mount owned volume: %v", err)
		}
		t.Cleanup(func() {
			cleanup, cancel := context.WithTimeout(context.Background(), 10*time.Second)
			defer cancel()
			if err := provider.Destroy(cleanup, handle.ID()); err != nil {
				t.Errorf("remove mounted test sandbox: %v", err)
			}
		})
		return handle
	}
	assertAttachment(t, false)
	first := create()
	assertAttachment(t, true)
	if err := first.WriteFile(ctx, "go-fixture.txt", []byte("go-persistent-volume")); err != nil {
		t.Fatalf("write volume as the sandbox user: %v", err)
	}
	passive, err := provider.ReadOnly(ctx, first.ID())
	if err != nil || passive == nil {
		t.Fatal("the running named workspace did not provide passive access")
	}
	if data, err := passive.ReadFile(ctx, "go-fixture.txt"); err != nil || string(data) != "go-persistent-volume" {
		t.Fatalf("passive Docker archive returned %d bytes: %v", len(data), err)
	}
	archive, err := passive.(codesandbox.PassiveArchiveReader).ExportFiles(ctx, "go-fixture.txt", codesandbox.ArchiveOptions{})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = archive.Close() })
	content := tar.NewReader(archive)
	if file, err := content.Next(); err != nil || file.Name != "go-fixture.txt" {
		t.Fatal("the live Docker archive lost its selected file")
	}
	if data, err := io.ReadAll(content); err != nil || string(data) != "go-persistent-volume" {
		t.Fatal("the live Docker archive did not preserve the selected bytes")
	}
	if _, err := content.Next(); err != io.EOF {
		t.Fatal("the live Docker archive included entries outside the selected file")
	}
	_ = archive.Close()
	if reader, err := other.ReadOnly(ctx, first.ID()); err != nil || reader != nil {
		t.Fatal("another scope observed the named workspace")
	}
	t.Run("ImportPersistentWorkspace", func(t *testing.T) {
		payload := bytes.Repeat([]byte("go-docker-workspace\x00"), 1<<18)
		var data bytes.Buffer
		writer := tar.NewWriter(&data)
		if err := writer.WriteHeader(&tar.Header{Name: "go-imported.bin", Mode: 06755,
			Uid: 12345, Gid: 12345, Size: int64(len(payload))}); err != nil {
			t.Fatal(err)
		}
		if _, err := writer.Write(payload); err != nil {
			t.Fatal(err)
		}
		if err := writer.Close(); err != nil {
			t.Fatal(err)
		}
		importer := first.(codesandbox.ArchiveImporter)
		if err := importer.ImportFiles(ctx, "go-restore", bytes.NewReader(data.Bytes()),
			codesandbox.ArchiveOptions{MaxBytes: int64(data.Len() - 1)}); !errors.Is(err, codesandbox.ErrInput) {
			t.Fatalf("an oversized import was accepted: %v", err)
		}
		if err := importer.ImportFiles(ctx, "go-restore", &data, codesandbox.ArchiveOptions{}); err != nil {
			t.Fatal(err)
		}
		got, err := passive.ReadFile(ctx, "go-restore/go-imported.bin")
		if err != nil || !bytes.Equal(got, payload) {
			t.Fatalf("imported file has %d bytes: %v", len(got), err)
		}
		result, err := first.Exec(ctx, `test "$(stat -c '%u:%g' go-restore/go-imported.bin)" = '65534:65534' && test -w go-restore/go-imported.bin && test ! -u go-restore/go-imported.bin && test ! -g go-restore/go-imported.bin`, codesandbox.ExecOptions{})
		if err != nil || result.ExitCode != 0 {
			t.Fatalf("the sandbox user does not own an unprivileged imported file: %v", err)
		}
		items, err := first.ReadDir(ctx, "/workspace")
		if err != nil || len(items) != 2 {
			t.Fatalf("the imported workspace retained unexpected files: %v", err)
		}
	})
	t.Run("HibernatePersistentWorkspace", func(t *testing.T) {
		suspended, err := first.(codesandbox.Hibernator).Hibernate(ctx)
		if err != nil || suspended.Mechanism != "pause" && suspended.Mechanism != "stop" ||
			suspended.ProcessesPreserved != (suspended.Mechanism == "pause") {
			t.Fatalf("hibernate owned sandbox: %+v, %v", suspended, err)
		}
		assertAttachment(t, true)
		if _, err := passive.ReadFile(ctx, "go-fixture.txt"); !errors.Is(err, codesandbox.ErrUnsupported) {
			t.Fatal("a passive reader accessed an inactive named workspace")
		}
		resumed, err := first.(codesandbox.Resumer).Resume(ctx)
		if err != nil || resumed.ProcessesPreserved != suspended.ProcessesPreserved {
			t.Fatalf("resume did not report the hibernation outcome: %+v, %v", resumed, err)
		}
		data, err := first.ReadFile(ctx, "go-fixture.txt")
		if err != nil || string(data) != "go-persistent-volume" {
			t.Fatal("hibernation lost the mounted workspace")
		}
	})
	lifecycle, ok := first.(codesandbox.LifecycleController)
	if !ok {
		t.Fatal("Docker did not expose explicit stop and start support")
	}
	t.Run("StopStartPersistentWorkspace", func(t *testing.T) {
		for range 2 {
			if err := lifecycle.Stop(ctx); err != nil {
				t.Fatal("the linked sandbox did not stop idempotently")
			}
		}
		if state, err := provider.Describe(ctx, first.ID()); err != nil || state.Status != codesandbox.Sleeping {
			t.Fatal("stopping a sandbox did not preserve its inactive handle")
		}
		assertAttachment(t, true)
		if data, err := first.ReadFile(ctx, "go-fixture.txt"); err != nil || string(data) != "go-persistent-volume" {
			t.Fatal("the stopped sandbox did not expose its persistent workspace file")
		}
		if state, err := provider.Describe(ctx, first.ID()); err != nil || state.Status != codesandbox.Sleeping {
			t.Fatal("reading the stopped workspace changed its lifecycle state")
		}
		for range 2 {
			if err := lifecycle.Start(ctx); err != nil {
				t.Fatal("the linked sandbox did not start idempotently")
			}
		}
		data, err := first.ReadFile(ctx, "go-fixture.txt")
		if err != nil || string(data) != "go-persistent-volume" {
			t.Fatal("explicit stop and start lost the mounted workspace")
		}
	})
	if err := lifecycle.Stop(ctx); err != nil {
		t.Fatalf("stop mounted sandbox while preserving its attachment: %v", err)
	}
	assertAttachment(t, true)
	if err := provider.RemoveVolume(ctx, name); err == nil {
		t.Fatal("allowed removal of a volume used by a stopped sandbox")
	}
	if err := provider.Destroy(ctx, first.ID()); err != nil {
		t.Fatalf("destroy first sandbox: %v", err)
	}
	assertAttachment(t, false)
	second := create()
	data, err := second.ReadFile(ctx, "go-fixture.txt")
	if err != nil || string(data) != "go-persistent-volume" {
		t.Fatalf("managed volume lost workspace data: %v", err)
	}
	if err := provider.Destroy(ctx, second.ID()); err != nil {
		t.Fatalf("destroy second sandbox: %v", err)
	}
	if err := provider.RemoveVolume(ctx, name); err != nil {
		t.Fatalf("remove detached owned volume: %v", err)
	}
	if exists, err := provider.VolumeExists(ctx, name); err != nil || exists {
		t.Fatalf("volume still present after removal: %v", err)
	}
}
