package e2b

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"context"
	"crypto/rand"
	"errors"
	"io"
	"net/http"
	"net/url"
	"os"
	"slices"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/core/codesandbox"
	"github.com/molecule-dev/molecule/go/internal/vendorwire"
)

func TestE2BIsolatedSandboxLive(t *testing.T) {
	if os.Getenv("MOLECULE_TEST_E2B") != "1" || os.Getenv("E2B_API_KEY") == "" {
		t.Skip("E2B live verification requires configured credentials and explicit opt-in")
	}
	scope := "go-" + strings.ToLower(rand.Text())
	provider, err := New(Config{Scope: scope, Template: "base", Lifetime: 3 * time.Minute})
	if err != nil {
		t.Fatal("could not configure E2B sandbox verification")
	}
	check := func(step string, err error) {
		t.Helper()
		if err != nil {
			var upstream *vendorwire.Failure
			if errors.As(err, &upstream) {
				t.Fatalf("%s failed with HTTP %d", step, upstream.Status)
			}
			t.Fatalf("%s failed (%T)", step, err)
		}
	}
	handle, err := provider.Create(t.Context(), codesandbox.Create{ProjectID: scope, Ephemeral: true,
		Labels: map[string]string{"purpose": "go-live-sandbox"}})
	check("create disposable sandbox", err)
	t.Cleanup(func() {
		for range 2 {
			ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
			err := provider.Destroy(ctx, handle.ID())
			cancel()
			if err == nil {
				return
			}
		}
		t.Error("the disposable sandbox could not be cleaned up")
	})
	descriptor, err := provider.Describe(t.Context(), handle.ID())
	check("inspect without resuming", err)
	if descriptor.Status != codesandbox.Running || descriptor.ProjectID != scope || descriptor.Labels["purpose"] != "go-live-sandbox" ||
		descriptor.TemplateRef == "" || descriptor.TemplateRef != descriptor.Template {
		t.Fatal("sandbox descriptor did not retain its scope, template, or running state")
	}
	items, err := provider.List(t.Context(), codesandbox.Query{ProjectID: scope, Statuses: []codesandbox.Status{codesandbox.Running},
		Labels: map[string]string{"purpose": "go-live-sandbox"}})
	check("list isolated project sandbox", err)
	if len(items) != 1 || items[0].ID != handle.ID() || !items[0].EndsAt.Equal(descriptor.EndsAt) {
		t.Fatal("scoped passive listing reset the sandbox deadline or returned another resource")
	}
	preview, err := handle.PreviewURL(0)
	check("construct preview address", err)
	if !strings.HasPrefix(preview, "https://5173-") {
		t.Fatal("preview did not use the default port")
	}
	const filename = "/tmp/go-e2b-probe.bin"
	binary := []byte{'g', 'o', '-', 0, 235, '\n'}
	check("write binary file", handle.WriteFile(t.Context(), filename, binary))
	contents, err := handle.ReadFile(t.Context(), filename)
	check("read binary file", err)
	if !bytes.Equal(contents, binary) {
		t.Fatal("guest file service did not preserve the exact bytes")
	}
	listing, err := handle.ReadDir(t.Context(), "/tmp")
	check("list guest directory", err)
	found := false
	for _, row := range listing {
		if row.Name == "go-e2b-probe.bin" && !row.Directory && row.Size == int64(len(binary)) {
			found = true
		}
	}
	if !found {
		t.Fatal("guest directory did not report the new file")
	}
	result, err := handle.Exec(t.Context(), `printf 'go-e2b-ok'; printf 'go-e2b-error' >&2; exit 7`, codesandbox.ExecOptions{})
	check("execute synthetic command and collect its result", err)
	if result.Stdout != "go-e2b-ok" || result.Stderr != "go-e2b-error" || result.ExitCode != 7 {
		t.Fatal("guest command changed stdout, stderr, or nonzero exit status")
	}
	background, err := handle.Exec(t.Context(), `nohup sleep 120 </dev/null >/dev/null 2>&1 & printf '%s' "$!"`, codesandbox.ExecOptions{})
	check("start a harmless process to verify hibernation", err)
	pid, err := strconv.Atoi(background.Stdout)
	if err != nil || pid <= 1 || background.ExitCode != 0 {
		t.Fatal("the fixture command did not return a process identifier")
	}
	hibernator := handle.(codesandbox.Hibernator)
	hibernated, err := hibernator.Hibernate(t.Context())
	check("hibernate disposable sandbox", err)
	if !hibernated.ProcessesPreserved || hibernated.Mechanism != "pause" {
		t.Fatal("E2B did not report a process-preserving suspension")
	}
	already, err := hibernator.Hibernate(t.Context())
	check("confirm the disposable sandbox was already paused", err)
	if !already.ProcessesPreserved || already.Mechanism != "pause" {
		t.Fatal("E2B did not report the idempotent suspended state")
	}
	paused, err := provider.Describe(t.Context(), handle.ID())
	check("inspect paused sandbox", err)
	if paused.Status != codesandbox.Sleeping {
		t.Fatal("passive description resumed a sleeping sandbox")
	}
	resumed, err := handle.(codesandbox.Resumer).Resume(t.Context())
	check("resume sandbox", err)
	if !resumed.ProcessesPreserved || resumed.Mechanism != "resume" {
		t.Fatal("E2B did not report process-preserving resume")
	}
	probe, err := handle.Exec(t.Context(), "kill -0 "+strconv.Itoa(pid), codesandbox.ExecOptions{})
	check("check the fixture process after resuming", err)
	if probe.ExitCode != 0 {
		t.Fatal("the E2B process did not survive suspension and resume")
	}
	check("update sandbox deadline", handle.KeepAlive(t.Context(), 2*time.Minute))
	contents, err = handle.ReadFile(t.Context(), filename)
	check("read binary file after resuming", err)
	if !bytes.Equal(contents, binary) {
		t.Fatal("sandbox did not retain its file across pause and wake")
	}
	check("remove temporary file", handle.DeleteFile(t.Context(), filename))
	if _, err := handle.ReadFile(t.Context(), filename); !errors.Is(err, codesandbox.ErrFileNotFound) {
		t.Fatal("guest did not distinguish a missing file")
	}
	check("delete disposable sandbox", provider.Destroy(t.Context(), handle.ID()))
	if _, err := provider.Describe(t.Context(), handle.ID()); !errors.Is(err, codesandbox.ErrNotFound) {
		t.Fatal("deleted sandbox was not reported missing")
	}
}

func TestE2BScopedVolumeAPILive(t *testing.T) {
	if os.Getenv("MOLECULE_TEST_E2B_VOLUME") != "1" || os.Getenv("E2B_API_KEY") == "" {
		t.Skip("E2B volume verification requires configured credentials and explicit opt-in")
	}
	scope := "go-" + strings.ToLower(rand.Text())
	name := scope + "-workspace"
	provider, err := New(Config{Scope: scope, Template: "base", Lifetime: 2 * time.Minute})
	if err != nil {
		t.Fatal("could not initialize E2B volume verification")
	}
	check := func(step string, err error) {
		t.Helper()
		if err != nil {
			var vendor *vendorwire.Failure
			if errors.As(err, &vendor) {
				t.Fatalf("%s failed with HTTP %d", step, vendor.Status)
			}
			t.Fatalf("%s failed (%T)", step, err)
		}
	}
	ctx := t.Context()
	exists, err := provider.VolumeExists(ctx, name)
	check("list E2B volumes", err)
	if exists {
		t.Fatal("the freshly generated volume name already exists")
	}
	t.Cleanup(func() {
		cleanup, cancel := context.WithTimeout(context.Background(), 25*time.Second)
		defer cancel()
		if err := provider.RemoveVolume(cleanup, name); err != nil {
			t.Error("could not clean up the isolated E2B volume")
		}
	})
	check("create isolated volume", provider.CreateVolume(ctx, name))
	check("reapply isolated volume creation", provider.CreateVolume(ctx, name))
	const mountPath = "/mnt/go-workspace"
	const file = mountPath + "/go-durability-probe"
	marker := []byte("go-e2b-volume-persistence")
	boot := func() codesandbox.Sandbox {
		t.Helper()
		handle, err := provider.Create(ctx, codesandbox.Create{ProjectID: scope, Ephemeral: true, VolumeName: name, VolumeMountPath: mountPath})
		check("boot disposable sandbox with its isolated volume", err)
		t.Cleanup(func() {
			cleanup, cancel := context.WithTimeout(context.Background(), 15*time.Second)
			defer cancel()
			if err := provider.Destroy(cleanup, handle.ID()); err != nil {
				t.Error("could not clean up the disposable E2B volume sandbox")
			}
		})
		return handle
	}
	first := boot()
	check("write the isolated E2B volume fixture", first.WriteFile(ctx, file, marker))
	volumes, err := provider.ListVolumes(ctx, codesandbox.ListVolumesOptions{NamePrefix: name})
	check("read scoped attached volume state", err)
	if len(volumes) != 1 || volumes[0].Name != name || !volumes[0].Attached {
		t.Fatal("the scoped volume did not report its observed attachment")
	}
	check("destroy the first disposable sandbox", provider.Destroy(ctx, first.ID()))
	second := boot()
	data, err := second.ReadFile(ctx, file)
	check("read the volume after replacing the sandbox", err)
	if second.ID() == first.ID() || !bytes.Equal(data, marker) {
		t.Fatal("the scoped volume did not preserve its files across sandbox replacement")
	}
	check("destroy the second disposable sandbox", provider.Destroy(ctx, second.ID()))
	check("remove isolated volume", provider.RemoveVolume(ctx, name))
	if found, err := provider.VolumeExists(ctx, name); err != nil || found {
		t.Fatal("the disposable volume was not removed")
	}
}

func TestE2BScopedSnapshotLive(t *testing.T) {
	if os.Getenv("MOLECULE_TEST_E2B_SNAPSHOT") != "1" || os.Getenv("E2B_API_KEY") == "" {
		t.Skip("E2B snapshot verification requires configured credentials and explicit opt-in")
	}
	scope := "go-" + strings.ToLower(rand.Text())
	name := scope + "-snapshot"
	provider, err := New(Config{Scope: scope, Template: "base", Lifetime: 3 * time.Minute})
	if err != nil {
		t.Fatal("could not configure E2B snapshot verification")
	}
	ctx, cancel := context.WithTimeout(t.Context(), 3*time.Minute)
	defer cancel()
	check := func(step string, err error) {
		t.Helper()
		if err != nil {
			var vendor *vendorwire.Failure
			if errors.As(err, &vendor) {
				t.Fatalf("%s failed with HTTP %d", step, vendor.Status)
			}
			t.Fatalf("%s failed (%T)", step, err)
		}
	}
	prior, err := provider.GetTemplate(ctx, name)
	check("find unused snapshot name", err)
	if prior != nil {
		t.Fatal("the freshly generated E2B snapshot name already exists")
	}
	t.Cleanup(func() {
		cleanup, cancel := context.WithTimeout(context.Background(), 25*time.Second)
		defer cancel()
		if err := provider.RemoveTemplate(cleanup, name); err != nil {
			t.Error("could not clean up the isolated E2B snapshot")
		}
	})
	boot := func(template string) codesandbox.Sandbox {
		t.Helper()
		handle, err := provider.Create(ctx, codesandbox.Create{ProjectID: scope, Ephemeral: true, Template: template})
		check("boot isolated sandbox", err)
		t.Cleanup(func() {
			cleanup, cancel := context.WithTimeout(context.Background(), 20*time.Second)
			defer cancel()
			if err := provider.Destroy(cleanup, handle.ID()); err != nil {
				t.Error("could not clean up an isolated E2B sandbox")
			}
		})
		return handle
	}
	initial := boot("")
	file := "/tmp/go-e2b-snapshot-proof.bin"
	expected := []byte{'g', 'o', '-', '\n', 0, 247}
	check("create benign snapshot fixture", initial.WriteFile(ctx, file, expected))
	template, err := provider.CommitTemplate(ctx, codesandbox.CommitTemplateOptions{SandboxID: initial.ID(), TemplateID: name, CapturePaths: []string{file}})
	check("commit scoped E2B snapshot", err)
	check("destroy the original sandbox", provider.Destroy(ctx, initial.ID()))
	rows, err := provider.ListTemplates(ctx, name)
	check("list scoped E2B snapshots", err)
	if len(rows) != 1 || rows[0].ID != name || rows[0].Ref != template.Ref || rows[0].InUse {
		t.Fatal("the snapshot was unavailable after its original sandbox was destroyed")
	}
	restored := boot(template.Ref)
	data, err := restored.ReadFile(ctx, file)
	check("read snapshot fixture in the replacement sandbox", err)
	if restored.ID() == initial.ID() || !bytes.Equal(data, expected) {
		t.Fatal("the restored sandbox did not retain the original snapshot data")
	}
	if err := provider.RemoveTemplate(ctx, name); !errors.Is(err, codesandbox.ErrTemplateInUse) {
		t.Fatal("the provider did not refuse to delete the template of a running sandbox")
	}
	check("destroy the replacement sandbox", provider.Destroy(ctx, restored.ID()))
	// The provider's inventory can retain a recently deleted VM briefly.
	until := time.Now().Add(15 * time.Second)
	for {
		err = provider.RemoveTemplate(ctx, name)
		if !errors.Is(err, codesandbox.ErrTemplateInUse) || time.Now().After(until) {
			check("remove the now-unused snapshot", err)
			break
		}
		select {
		case <-ctx.Done():
			check("wait for the inventory to reflect sandbox deletion", ctx.Err())
		case <-time.After(500 * time.Millisecond):
		}
	}
	removed, err := provider.GetTemplate(ctx, name)
	check("confirm the disposable template is absent", err)
	if removed != nil {
		t.Fatal("the scoped snapshot was left behind")
	}
}

func TestE2BReadOnlyLive(t *testing.T) {
	if os.Getenv("MOLECULE_TEST_E2B_READONLY") != "1" || os.Getenv("E2B_API_KEY") == "" {
		t.Skip("E2B passive access verification requires configured credentials and explicit opt-in")
	}
	scope := "go-" + strings.ToLower(rand.Text())
	p, err := New(Config{Scope: scope, Template: "base", Lifetime: 3 * time.Minute})
	if err != nil {
		t.Fatal("could not configure passive E2B verification")
	}
	ctx, cancel := context.WithTimeout(t.Context(), 2*time.Minute)
	defer cancel()
	instance, err := p.Create(ctx, codesandbox.Create{ProjectID: scope, Ephemeral: true})
	if err != nil {
		t.Fatal("could not create isolated E2B sandbox")
	}
	t.Cleanup(func() {
		cleanup, cancel := context.WithTimeout(context.Background(), 20*time.Second)
		defer cancel()
		if err := p.Destroy(cleanup, instance.ID()); err != nil {
			t.Error("could not clean up the passive E2B fixture")
		}
	})
	const filename = "/tmp/go-passive-read.bin"
	expected := []byte{'g', 'o', '-', 0, 253}
	if err := instance.WriteFile(ctx, filename, expected); err != nil {
		t.Fatal("could not write the isolated passive-read fixture")
	}
	before, err := p.Describe(ctx, instance.ID())
	if err != nil || before.EndsAt.IsZero() {
		t.Fatal("could not observe the sandbox deadline")
	}
	passive, err := New(Config{Scope: scope, Template: "base"})
	if err != nil {
		t.Fatal("could not configure an independent E2B observer")
	}
	reader, err := passive.ReadOnly(ctx, instance.ID())
	if err != nil || reader == nil {
		t.Fatal("the running E2B sandbox did not expose passive access")
	}
	data, err := reader.ReadFile(ctx, filename)
	if err != nil || !bytes.Equal(data, expected) {
		t.Fatal("the running E2B sandbox did not preserve exact passive file bytes")
	}
	after, err := p.Describe(ctx, instance.ID())
	if err != nil || !after.EndsAt.Equal(before.EndsAt) {
		t.Fatal("passive access changed the sandbox deadline")
	}
	lifecycle := instance.(codesandbox.LifecycleController)
	if err := lifecycle.Stop(ctx); err != nil {
		t.Fatal("could not suspend the passive-access fixture")
	}
	if _, err := reader.ReadFile(ctx, filename); !errors.Is(err, codesandbox.ErrUnsupported) {
		t.Fatal("an existing passive reader accessed a paused sandbox")
	}
	if fresh, err := passive.ReadOnly(ctx, instance.ID()); err != nil || fresh != nil {
		t.Fatal("a paused sandbox issued a new passive reader")
	}
	sleeping, err := p.Describe(ctx, instance.ID())
	if err != nil || sleeping.Status != codesandbox.Sleeping {
		t.Fatal("passive reads woke the suspended sandbox")
	}
	if err := lifecycle.Start(ctx); err != nil {
		t.Fatal("the lifecycle controller did not resume the E2B sandbox")
	}
}

func TestE2BProcessStreamsLive(t *testing.T) {
	if os.Getenv("MOLECULE_TEST_E2B_STREAMS") != "1" || os.Getenv("E2B_API_KEY") == "" {
		t.Skip("E2B process verification requires configured credentials and explicit opt-in")
	}
	scope := "go-" + strings.ToLower(rand.Text())
	p, err := New(Config{Scope: scope, Template: "base", Lifetime: 3 * time.Minute})
	if err != nil {
		t.Fatal("could not configure E2B process verification")
	}
	ctx, cancel := context.WithTimeout(t.Context(), 2*time.Minute)
	defer cancel()
	instance, err := p.Create(ctx, codesandbox.Create{ProjectID: scope, Ephemeral: true})
	if err != nil {
		t.Fatal("could not create the isolated E2B command sandbox")
	}
	t.Cleanup(func() {
		cleanup, cancel := context.WithTimeout(context.Background(), 20*time.Second)
		defer cancel()
		if err := p.Destroy(cleanup, instance.ID()); err != nil {
			t.Error("could not clean up the process fixture sandbox")
		}
	})
	spawner := instance.(codesandbox.ProcessSpawner)
	for _, mode := range []string{"pipes", "terminal"} {
		t.Run(mode, func(t *testing.T) {
			options := codesandbox.SpawnOptions{ExecOptions: codesandbox.ExecOptions{Timeout: 20 * time.Second}}
			command := `printf 'go-ready\n'; IFS= read -r line; printf 'go-pipe:%s\n' "$line"; printf 'go-stderr\n' >&2; exit 7`
			stream := codesandbox.ProcessStdout
			if mode == "terminal" {
				options.Terminal = &codesandbox.TerminalSize{Columns: 80, Rows: 24}
				command = `stty -echo; printf 'go-ready\n'; IFS= read -r line; printf 'go-pty:%s:' "$line"; stty size`
				stream = codesandbox.ProcessPTY
			}
			child, err := spawner.Spawn(ctx, command, options)
			if err != nil || child.PID() == 0 {
				t.Fatal("the live stream did not acknowledge an actual process")
			}
			defer child.Kill(ctx)
			var primary, secondary strings.Builder
			for chunk := range child.Output() {
				if chunk.Stream != stream {
					secondary.Write(chunk.Data)
					continue
				}
				primary.Write(chunk.Data)
				if strings.Contains(primary.String(), "go-ready") {
					break
				}
			}
			if !strings.Contains(primary.String(), "go-ready") {
				t.Fatal("the live process did not stream output before receiving input")
			}
			if mode == "terminal" {
				if err := child.Resize(ctx, codesandbox.TerminalSize{Columns: 114, Rows: 49}); err != nil {
					t.Fatal("the live terminal did not resize its PTY")
				}
			}
			if err := child.WriteInput(ctx, []byte("go-live-input\n")); err != nil {
				t.Fatal("the live E2B command rejected its input")
			}
			for chunk := range child.Output() {
				if chunk.Stream == stream {
					primary.Write(chunk.Data)
				} else {
					secondary.Write(chunk.Data)
				}
			}
			exit, err := child.Wait(ctx)
			if mode == "pipes" && (err != nil || exit != 7 || !strings.Contains(primary.String(), "go-pipe:go-live-input") || secondary.String() != "go-stderr\n") {
				t.Fatal("the live pipe process did not preserve input, error output, and nonzero exit")
			}
			if mode == "terminal" && (err != nil || exit != 0 || !strings.Contains(primary.String(), "go-pty:go-live-input:49 114") || secondary.Len() != 0) {
				t.Fatal("the live terminal did not preserve input, output, and resized geometry")
			}
		})
	}
	child, err := spawner.Spawn(ctx, "sleep 30", codesandbox.SpawnOptions{})
	if err != nil || child.Kill(ctx) != nil {
		t.Fatal("could not stop the long-running fixture by its process handle")
	}
	if exit, err := child.Wait(ctx); err != nil || exit == 0 {
		t.Fatal("the live process did not report the observed signal exit")
	}
}

func TestE2BArchiveStreamLive(t *testing.T) {
	if os.Getenv("MOLECULE_TEST_E2B_ARCHIVE") != "1" || os.Getenv("E2B_API_KEY") == "" {
		t.Skip("E2B archive verification requires configured credentials and explicit opt-in")
	}
	scope := "go-" + strings.ToLower(rand.Text())
	p, err := New(Config{Scope: scope, Template: "base", Lifetime: 3 * time.Minute})
	if err != nil {
		t.Fatal("could not configure the E2B archive fixture")
	}
	ctx, cancel := context.WithTimeout(t.Context(), 2*time.Minute)
	defer cancel()
	instance, err := p.Create(ctx, codesandbox.Create{ProjectID: scope, Ephemeral: true})
	if err != nil {
		t.Fatal("could not create the isolated E2B archive sandbox")
	}
	t.Cleanup(func() {
		cleanup, cancel := context.WithTimeout(context.Background(), 20*time.Second)
		defer cancel()
		if err := p.Destroy(cleanup, instance.ID()); err != nil {
			t.Error("could not clean up the archive fixture sandbox")
		}
	})
	const root = "/tmp/go archive's"
	const large = 17 << 20
	result, err := instance.Exec(ctx, "mkdir -- "+shellQuote(root)+" && truncate -s 17M -- "+shellQuote(root+"/go-large.bin"), codesandbox.ExecOptions{})
	if err != nil || result.ExitCode != 0 {
		t.Fatal("could not create the isolated archive test directory")
	}
	want := []byte{'g', 'o', '-', 249, 0, '\n'}
	if err := instance.WriteFile(ctx, root+"/go-small.bin", want); err != nil {
		t.Fatal("could not write the archive's binary fixture")
	}
	exporter := instance.(codesandbox.ArchiveExporter)
	stream, err := exporter.ExportFiles(ctx, root, codesandbox.ArchiveOptions{MaxBytes: 20 << 20, Timeout: 60 * time.Second})
	if err != nil {
		t.Fatal("could not open the live archived directory")
	}
	defer stream.Close()
	receive := tar.NewReader(stream)
	var smallFound, largeFound bool
	for {
		item, err := receive.Next()
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			t.Fatal("the cloud archive did not produce a complete tar stream")
		}
		switch item.Name {
		case "go archive's/":
			if item.Typeflag != tar.TypeDir {
				t.Fatal("the cloud archive did not retain its directory root")
			}
		case "go archive's/go-small.bin":
			digest, err := io.ReadAll(receive)
			if err != nil || !bytes.Equal(digest, want) {
				t.Fatal("the cloud archive changed binary file contents")
			}
			smallFound = true
		case "go archive's/go-large.bin":
			length, err := io.Copy(io.Discard, receive)
			if err != nil || length != large || item.Size != large {
				t.Fatal("the cloud archive did not stream the full large member")
			}
			largeFound = true
		default:
			t.Fatal("the cloud archive included an unexpected path")
		}
	}
	if _, err := io.Copy(io.Discard, stream); err != nil || stream.Close() != nil || !smallFound || !largeFound {
		t.Fatal("the archive did not stream both rooted members and clean up its scratch file")
	}
	directory, err := instance.ReadDir(ctx, "/tmp")
	if err != nil {
		t.Fatal("could not confirm cleanup of the cloud tar fixture")
	}
	for _, entry := range directory {
		if strings.HasPrefix(entry.Name, "go-molecule-archive-") {
			t.Fatal("the cloud archive left remote scratch behind")
		}
	}
}

func TestE2BArchiveImportLive(t *testing.T) {
	if os.Getenv("MOLECULE_TEST_E2B_ARCHIVE") != "1" || os.Getenv("E2B_API_KEY") == "" {
		t.Skip("E2B archive verification requires configured credentials and explicit opt-in")
	}
	scope := "go-" + strings.ToLower(rand.Text())
	p, err := New(Config{Scope: scope, Template: "base", Lifetime: 3 * time.Minute})
	if err != nil {
		t.Fatal("could not configure the isolated E2B archive import fixture")
	}
	ctx, cancel := context.WithTimeout(t.Context(), 2*time.Minute)
	defer cancel()
	instance, err := p.Create(ctx, codesandbox.Create{ProjectID: scope, Ephemeral: true})
	if err != nil {
		t.Fatal("could not allocate the isolated archive import sandbox")
	}
	t.Cleanup(func() {
		cleanup, cancel := context.WithTimeout(context.Background(), 20*time.Second)
		defer cancel()
		if err := p.Destroy(cleanup, instance.ID()); err != nil {
			t.Error("could not clean up the archive import sandbox")
		}
	})
	const destination = "/tmp/go-import's target"
	result, err := instance.Exec(ctx, "mkdir -- "+shellQuote(destination), codesandbox.ExecOptions{})
	if err != nil || result.ExitCode != 0 {
		t.Fatal("could not prepare the isolated archive import directory")
	}
	if err := instance.WriteFile(ctx, destination+"/go-existing", []byte("go-preserved")); err != nil {
		t.Fatal("could not prepare the existing file fixture")
	}
	binary := []byte{'g', 'o', 0, 248}
	const large = 5 << 20
	data := createTarFixture(t,
		tarFixture{header: tar.Header{Name: "go-readable", Typeflag: tar.TypeReg, Mode: 06755, Uid: 1102, Gid: 1103}, data: binary},
		tarFixture{header: tar.Header{Name: "go-large", Typeflag: tar.TypeReg, Mode: 0600}, data: make([]byte, large)},
		tarFixture{header: tar.Header{Name: "go-link", Typeflag: tar.TypeSymlink, Linkname: "go-readable"}},
	)
	importer := instance.(codesandbox.ArchiveImporter)
	if err := importer.ImportFiles(ctx, destination, bytes.NewReader(data), codesandbox.ArchiveOptions{MaxBytes: 8 << 20, Timeout: 90 * time.Second}); err != nil {
		t.Fatalf("the live E2B archive import failed: %v", err)
	}
	for name, want := range map[string][]byte{"go-readable": binary, "go-link": binary, "go-existing": []byte("go-preserved")} {
		got, err := instance.ReadFile(ctx, destination+"/"+name)
		if err != nil || !bytes.Equal(got, want) {
			t.Fatal("the live archive import changed files, symlinks, or existing data")
		}
	}
	stat := "stat -c '%a' -- " + shellQuote(destination+"/go-readable") + " && stat -c '%s' -- " + shellQuote(destination+"/go-large")
	result, err = instance.Exec(ctx, stat, codesandbox.ExecOptions{})
	if err != nil || result.ExitCode != 0 || result.Stdout != "755\n"+strconv.Itoa(large)+"\n" {
		t.Fatal("the live import restored privileged bits or truncated a multi-piece member")
	}
	entries, err := instance.ReadDir(ctx, "/tmp")
	if err != nil {
		t.Fatal("could not confirm archive import cleanup")
	}
	for _, entry := range entries {
		if strings.HasPrefix(entry.Name, "go-molecule-archive-") {
			t.Fatal("archive import left its tar or piece behind")
		}
	}
}

func TestE2BDenyByDefaultEgressLive(t *testing.T) {
	if os.Getenv("MOLECULE_TEST_E2B_EGRESS") != "1" || os.Getenv("E2B_API_KEY") == "" {
		t.Skip("E2B egress verification requires configured credentials and explicit opt-in")
	}
	p, err := New(Config{Scope: "go-" + strings.ToLower(rand.Text()), Template: "base"})
	if err != nil {
		t.Fatal("could not configure the isolated E2B egress probe")
	}
	result, err := p.VerifyEgress(t.Context())
	if err != nil || result.State != codesandbox.EgressFiltered {
		t.Fatalf("the live E2B probe did not demonstrate filtering (%s): %v", result.State, err)
	}
}

func TestE2BPublicInternetRetainsPrivateNetworkDenialsLive(t *testing.T) {
	if os.Getenv("MOLECULE_TEST_E2B_EGRESS") != "1" || os.Getenv("E2B_API_KEY") == "" {
		t.Skip("E2B egress verification requires configured credentials and explicit opt-in")
	}
	p, err := New(Config{Scope: "go-" + strings.ToLower(rand.Text()), Template: "base", AllowOut: []string{egressControl, "*.npmjs.org"}})
	if err != nil {
		t.Fatal("could not configure the public-only E2B network fixture")
	}
	ctx, cancel := context.WithTimeout(t.Context(), time.Minute)
	defer cancel()
	instance, err := p.Create(ctx, codesandbox.Create{ProjectID: "go-public-egress", Ephemeral: true})
	if err != nil {
		t.Fatal("could not allocate the isolated public-only network fixture")
	}
	t.Cleanup(func() {
		cleanup, cancel := context.WithTimeout(context.Background(), 15*time.Second)
		defer cancel()
		if err := p.Destroy(cleanup, instance.ID()); err != nil {
			t.Error("could not clean up the public-only network fixture")
		}
	})
	if err := instance.(codesandbox.PublicInternetNetwork).AllowPublicInternet(ctx); err != nil {
		t.Fatalf("the isolated network update failed: %v", err)
	}
	state, err := p.lookup(ctx, instance.ID())
	if err != nil || state.Network == nil || len(state.Network.AllowOut) != 0 || len(state.Network.DenyOut) != len(nonPublicIPv4) {
		t.Fatal("the provider did not report the public-only network state")
	}
	for _, required := range nonPublicIPv4 {
		if !slices.Contains(state.Network.DenyOut, required) {
			t.Fatal("the reported network policy omitted a private range")
		}
	}
}

func TestE2BSignedArchiveReadLeaseLive(t *testing.T) {
	if os.Getenv("MOLECULE_TEST_E2B_SIGNED_ARCHIVE") != "1" || os.Getenv("E2B_API_KEY") == "" {
		t.Skip("E2B signed archive verification requires configured credentials and explicit opt-in")
	}
	p, err := New(Config{Scope: "go-" + strings.ToLower(rand.Text()), Template: "base", Lifetime: 2 * time.Minute})
	if err != nil {
		t.Fatal("could not configure the signed archive fixture")
	}
	ctx, cancel := context.WithTimeout(t.Context(), 2*time.Minute)
	defer cancel()
	instance, err := p.Create(ctx, codesandbox.Create{ProjectID: "go-signed-archive", Ephemeral: true})
	if err != nil {
		t.Fatal("could not allocate the signed archive fixture")
	}
	t.Cleanup(func() {
		cleanup, cancel := context.WithTimeout(context.Background(), 15*time.Second)
		defer cancel()
		if err := p.Destroy(cleanup, instance.ID()); err != nil {
			t.Error("could not clean up the signed archive sandbox")
		}
	})
	const root = "/tmp/go-signed-archive"
	const content = "go-signed-read-only"
	result, err := instance.Exec(ctx, "mkdir -- "+root, codesandbox.ExecOptions{})
	if err != nil || result.ExitCode != 0 || instance.WriteFile(ctx, root+"/go-proof", []byte(content)) != nil {
		t.Fatal("could not prepare the signed archive data")
	}
	const budget = 30 * time.Second
	start := time.Now()
	lease, err := instance.(codesandbox.SignedArchiveExporter).ExportArchive(ctx, root,
		codesandbox.SignedArchiveOptions{ArchiveOptions: codesandbox.ArchiveOptions{MaxBytes: 32 << 10, Timeout: budget}, MaxSourceBytes: 32 << 10})
	if err != nil {
		t.Fatal("could not prepare an expiring archive read lease")
	}
	defer lease.Close()
	url, err := url.Parse(lease.ReadURL())
	if err != nil || url.Scheme != "https" || url.Query().Get("signature") == "" ||
		url.Query().Get("signature_expiration") != strconv.FormatInt(lease.ExpiresAt().Unix(), 10) ||
		!lease.ExpiresAt().After(start) || lease.ExpiresAt().After(start.Add(budget)) {
		t.Fatal("the read lease did not enforce the requested archive deadline")
	}
	client := &http.Client{Timeout: 10 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	get := func() *http.Response {
		t.Helper()
		request, err := http.NewRequestWithContext(ctx, http.MethodGet, lease.ReadURL(), nil)
		if err != nil {
			t.Fatal("could not construct the read lease request")
		}
		response, err := client.Do(request)
		if err != nil {
			t.Fatal("the signed read lease could not be reached")
		}
		return response
	}
	response := get()
	if response.StatusCode != http.StatusOK {
		_ = response.Body.Close()
		t.Fatalf("the signed read lease returned HTTP %d", response.StatusCode)
	}
	data, err := io.ReadAll(io.LimitReader(response.Body, 32<<10))
	_ = response.Body.Close()
	if err != nil {
		t.Fatal("could not read the signed compressed archive")
	}
	zipped, err := gzip.NewReader(bytes.NewReader(data))
	if err != nil {
		t.Fatal("the signed read lease did not serve a gzip archive")
	}
	defer zipped.Close()
	reader := tar.NewReader(zipped)
	base, err := reader.Next()
	if err != nil || base.Name != "go-signed-archive/" || base.Typeflag != tar.TypeDir {
		t.Fatal("the signed archive did not retain its root directory")
	}
	entry, err := reader.Next()
	if err != nil || entry.Name != "go-signed-archive/go-proof" || entry.Size != int64(len(content)) {
		t.Fatal("the signed archive did not serve the expected member")
	}
	proof, err := io.ReadAll(reader)
	if err != nil || string(proof) != content || lease.Close() != nil {
		t.Fatal("the signed archive did not restore its bytes or clean up")
	}
	response = get()
	_ = response.Body.Close()
	if response.StatusCode == http.StatusOK {
		t.Fatal("the signed URL remained usable after cleanup")
	}
}
