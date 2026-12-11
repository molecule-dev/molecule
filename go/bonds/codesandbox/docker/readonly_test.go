package docker

import (
	"archive/tar"
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/molecule-dev/molecule/go/bonds/http/nethttp"
	"github.com/molecule-dev/molecule/go/core/codesandbox"
)

func TestDockerPassiveWorkspaceArchiveUsesNoExec(t *testing.T) {
	const scope = "go-passive-docker"
	const payload = "go-workspace-data"
	id := strings.Repeat("c", 64)
	var running atomic.Bool
	running.Store(true)
	var calls atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.Method + " " + r.URL.Path {
		case "GET /containers/" + id + "/json":
			var result inspection
			result.ID = id
			result.State.Running = running.Load()
			result.Config.Labels = map[string]string{labelScope: scope}
			result.Mounts = []inspectedMount{{Type: "volume", Name: scope + "-volume", Destination: "/workspace"}}
			_ = json.NewEncoder(w).Encode(result)
		case "GET /containers/" + id + "/archive":
			if r.URL.Query().Get("path") != "/workspace" {
				t.Error("the passive request did not stay at the workspace root")
			}
			calls.Add(1)
			writer := tar.NewWriter(w)
			defer writer.Close()
			if writer.WriteHeader(&tar.Header{Name: "workspace/", Typeflag: tar.TypeDir, Mode: 0755}) != nil ||
				writer.WriteHeader(&tar.Header{Name: "workspace/go-data", Typeflag: tar.TypeReg, Size: int64(len(payload)), Mode: 06755, Uid: 1024}) != nil {
				t.Error("could not build the workspace archive fixture")
				return
			}
			_, _ = writer.Write([]byte(payload))
		default:
			t.Error("the passive reader attempted an execution or lifecycle operation")
			http.NotFound(w, r)
		}
	}))
	defer server.Close()
	client, err := nethttp.New(nethttp.Config{BaseURL: server.URL})
	if err != nil {
		t.Fatal(err)
	}
	provider, err := New(Config{Scope: scope, Client: client})
	if err != nil {
		t.Fatal(err)
	}
	reader, err := provider.ReadOnly(t.Context(), id)
	if err != nil || reader == nil {
		t.Fatal("could not obtain passive Docker access")
	}
	if got, err := reader.ReadFile(t.Context(), "go-data"); err != nil || !bytes.Equal(got, []byte(payload)) || calls.Load() != 1 {
		t.Fatal("passive Docker access did not return the streamed workspace file")
	}
	archiver := reader.(codesandbox.PassiveArchiveReader)
	archive, err := archiver.ExportFiles(t.Context(), "go-data", codesandbox.ArchiveOptions{})
	if err != nil {
		t.Fatal(err)
	}
	content := tar.NewReader(archive)
	header, err := content.Next()
	if err != nil || header.Name != "go-data" || header.Mode != 0755 || header.Uid != 0 {
		t.Fatal("passive export did not normalize the requested root entry")
	}
	if got, err := io.ReadAll(content); err != nil || string(got) != payload {
		t.Fatal("passive export lost the selected file")
	}
	if _, err := content.Next(); err != io.EOF {
		t.Fatal("passive export included entries outside the requested file")
	}
	_ = archive.Close()
	small, err := archiver.ExportFiles(t.Context(), "go-data", codesandbox.ArchiveOptions{MaxBytes: 100})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := io.Copy(io.Discard, small); !errors.Is(err, codesandbox.ErrOutput) {
		t.Fatal("the passive archive exceeded its byte limit")
	}
	_ = small.Close()
	running.Store(false)
	if got, err := provider.ReadOnly(t.Context(), id); got != nil || err != nil {
		t.Fatal("a stopped container issued a passive reader")
	}
	if _, err := reader.ReadFile(t.Context(), "go-data"); !errors.Is(err, codesandbox.ErrUnsupported) || calls.Load() != 3 {
		t.Fatal("a stopped container issued another archive")
	}
	linked := &sandbox{provider: provider, id: id}
	if got, err := linked.ReadFile(t.Context(), "go-data"); err != nil || string(got) != payload || calls.Load() != 4 {
		t.Fatal("a linked stopped sandbox did not read through the scoped workspace root")
	}
}
