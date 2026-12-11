package mirror_test

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"os"
	"strings"
	"testing"
	"testing/iotest"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/uploads/filesystem"
	"github.com/molecule-dev/molecule/go/bonds/uploads/mirror"
	"github.com/molecule-dev/molecule/go/core/uploads"
	"github.com/molecule-dev/molecule/go/internal/uploadtest"
)

type overrideUpload struct {
	uploads.Provider
	write func(context.Context, uploads.Input) (uploads.File, error)
}

type unavailableReader struct{ uploads.Provider }

func (unavailableReader) Get(context.Context, string) (io.ReadCloser, error) {
	panic("go-target-private-fixture")
}

func (unavailableReader) Exists(context.Context, string) (bool, error) {
	panic("go-target-private-fixture")
}

func (p overrideUpload) Upload(ctx context.Context, input uploads.Input) (uploads.File, error) {
	return p.write(ctx, input)
}

type abortTarget struct {
	uploads.Provider
	ids     []string
	onAbort func(context.Context) error
}

func (p *abortTarget) Abort(ctx context.Context, id string) error {
	p.ids = append(p.ids, id)
	if p.onAbort != nil {
		if err := p.onAbort(ctx); err != nil {
			return err
		}
	}
	return p.Provider.Delete(ctx, id)
}

func localStorage(t *testing.T) (*filesystem.Provider, string) {
	t.Helper()
	root := t.TempDir()
	provider, err := filesystem.Open(t.Context(), root, 128<<10)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = provider.Close() })
	return provider, root
}

func TestMirrorFallsBackAndReportsUnknownWhenAReaderFails(t *testing.T) {
	primary, _ := localStorage(t)
	backup, _ := localStorage(t)
	var events []mirror.Failure
	provider, err := mirror.New(mirror.Config{
		Targets: []mirror.Target{{Name: "go-primary", Storage: unavailableReader{primary}}, {Name: "go-backup", Storage: backup}},
		TempDir: t.TempDir(), OnTargetFailure: func(failure mirror.Failure) { events = append(events, failure) },
	})
	if err != nil {
		t.Fatal(err)
	}
	ctx := t.Context()
	const contents = "go-backup-copy"
	file, err := provider.Upload(ctx, uploads.Input{Body: strings.NewReader(contents), MIMEType: "text/plain"})
	if err != nil {
		t.Fatal("could not stage the mirror fixture")
	}
	reader, err := provider.Get(ctx, file.ID)
	if err != nil {
		t.Fatal("the mirror did not attempt its backup copy")
	}
	data, err := io.ReadAll(reader)
	_ = reader.Close()
	if err != nil || string(data) != contents {
		t.Fatal("the backup copy did not preserve the file")
	}
	locations, err := provider.Locate(ctx, file.ID)
	if err != nil || len(locations) != 2 || locations[0].Target != "go-primary" || locations[0].Present != nil ||
		locations[1].Target != "go-backup" || locations[1].Present == nil || !*locations[1].Present {
		t.Fatal("the failed inspection hid a healthy copy or reported an unverified absence")
	}
	if len(events) != 2 || events[0].Operation != "get" || events[1].Operation != "head" ||
		strings.Contains(events[0].Error()+events[1].Error(), "go-target-private-fixture") {
		t.Fatal("the target diagnostics were missing or exposed private information")
	}
}

func TestMirrorRejectsIncompleteSourcesBeforeWritingTargets(t *testing.T) {
	local, directory := localStorage(t)
	staging := t.TempDir()
	provider, err := mirror.New(mirror.Config{Targets: []mirror.Target{{Name: "go-local", Storage: local}},
		MaxBytes: 1024, TempDir: staging})
	if err != nil {
		t.Fatal("could not configure the mirror source fixture")
	}
	failed := errors.New("go-source-read-failed")
	for _, tc := range []struct {
		name string
		body io.Reader
		want error
	}{
		{"sourceError", io.MultiReader(strings.NewReader(strings.Repeat("x", 600)), iotest.ErrReader(failed)), failed},
		{"sizeLimit", strings.NewReader(strings.Repeat("x", 1025)), uploads.ErrTooLarge},
	} {
		t.Run(tc.name, func(t *testing.T) {
			file, err := provider.Upload(t.Context(), uploads.Input{Body: tc.body, MIMEType: "text/plain"})
			if !errors.Is(err, tc.want) || file.Uploaded || file.ID != "" {
				t.Fatal("the mirror reported an incomplete source as a committed upload")
			}
		})
	}
	for _, root := range []string{staging, directory} {
		if files, err := os.ReadDir(root); err != nil || len(files) != 0 {
			t.Fatal("an incomplete source left staged bytes or a target copy behind")
		}
	}
}

func TestMirrorRequiredRollbackSurvivesObserverPanic(t *testing.T) {
	primary, primaryRoot := localStorage(t)
	failing, failingRoot := localStorage(t)
	ready := make(chan struct{})
	failure := errors.New("go-private-transport-detail")
	backend := overrideUpload{Provider: primary, write: func(ctx context.Context, input uploads.Input) (uploads.File, error) {
		file, err := primary.Upload(ctx, input)
		close(ready)
		return file, err
	}}
	partial := overrideUpload{Provider: failing, write: func(ctx context.Context, input uploads.Input) (uploads.File, error) {
		<-ready
		file, err := failing.Upload(ctx, input)
		return file, errors.Join(err, failure)
	}}
	provider, err := mirror.New(mirror.Config{Targets: []mirror.Target{{Name: "go-primary", Storage: backend}, {Name: "go-required", Storage: partial}},
		OnTargetFailure: func(event mirror.Failure) { panic("go-observer-panic") }, TempDir: t.TempDir()})
	if err != nil {
		t.Fatal(err)
	}
	file, err := provider.Upload(t.Context(), uploads.Input{Body: strings.NewReader("go-local-upload"), MIMEType: "text/plain"})
	if file.Uploaded || !errors.Is(err, failure) || strings.Contains(err.Error(), failure.Error()) {
		t.Fatal("required target failure did not abort with a safe diagnostic")
	}
	for _, directory := range []string{primaryRoot, failingRoot} {
		if entries, err := os.ReadDir(directory); err != nil || len(entries) != 0 {
			t.Fatal("rollback did not remove every already-written copy")
		}
	}
}

func TestMirrorAbortsEachScopedCopy(t *testing.T) {
	local, _ := localStorage(t)
	remote, _ := localStorage(t)
	primary, secondary := &abortTarget{Provider: local}, &abortTarget{Provider: remote}
	secondaryStarted := make(chan struct{})
	primary.onAbort = func(ctx context.Context) error {
		select {
		case <-secondaryStarted:
			return nil
		case <-ctx.Done():
			return ctx.Err()
		}
	}
	secondary.onAbort = func(context.Context) error {
		close(secondaryStarted)
		return nil
	}
	provider, err := mirror.New(mirror.Config{Targets: []mirror.Target{{Name: "go-primary", Storage: primary}, {Name: "go-secondary", Storage: secondary}}, TempDir: t.TempDir()})
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	file, err := provider.Upload(ctx, uploads.Input{Body: strings.NewReader("go-scoped-abort-fixture"), MIMEType: "text/plain"})
	if err != nil {
		t.Fatal(err)
	}
	copies, ok := mirror.ParseID(file.ID)
	if !ok || len(copies) != 2 || provider.Abort(ctx, file.ID) != nil {
		t.Fatal("the mirror could not abort its stored copies")
	}
	for i, target := range []*abortTarget{primary, secondary} {
		if len(target.ids) != 1 || target.ids[0] != copies[i].ID {
			t.Fatal("the mirror delegated an abort outside its target-specific ID")
		}
		if _, err := target.Get(ctx, copies[i].ID); !errors.Is(err, uploads.ErrMissing) {
			t.Fatal("a mirror copy survived the delegated abort")
		}
	}
}

func TestMirrorOptionalAndLegacyIDs(t *testing.T) {
	primary, primaryRoot := localStorage(t)
	failing, failingRoot := localStorage(t)
	failure := errors.New("go-optional-backend-unavailable")
	partial := overrideUpload{Provider: failing, write: func(ctx context.Context, input uploads.Input) (uploads.File, error) {
		written, err := failing.Upload(ctx, input)
		return written, errors.Join(err, failure)
	}}
	var observed []mirror.Failure
	provider, err := mirror.New(mirror.Config{Targets: []mirror.Target{{Name: "go-primary", Storage: primary}, {Name: "go-optional", Storage: partial, Optional: true}},
		OnTargetFailure: func(event mirror.Failure) { observed = append(observed, event) }, TempDir: t.TempDir()})
	if err != nil {
		t.Fatal(err)
	}
	file, err := provider.Upload(t.Context(), uploads.Input{Body: strings.NewReader("go-optional"), MIMEType: "text/plain"})
	copies, parsed := mirror.ParseID(file.ID)
	if err != nil || !parsed || len(copies) != 1 || copies[0].Target != "go-primary" || len(observed) != 1 || observed[0].Operation != "upload" {
		t.Fatal("optional failure invalidated the successful mirror")
	}
	if entries, err := os.ReadDir(failingRoot); err != nil || len(entries) != 0 {
		t.Fatal("an optional target's partially committed copy was leaked")
	}
	if observed[0].Error() == failure.Error() || !errors.Is(&observed[0], failure) {
		t.Fatal("target diagnostic lost its typed cause or exposed backend data")
	}
	const legacy = "go-legacy-file"
	old, err := primary.Upload(t.Context(), uploads.Input{Body: strings.NewReader(legacy), MIMEType: "text/plain"})
	if err != nil {
		t.Fatal(err)
	}
	read, err := provider.Get(t.Context(), old.ID)
	if err != nil {
		t.Fatal(err)
	}
	data, err := io.ReadAll(read)
	_ = read.Close()
	if err != nil || string(data) != legacy {
		t.Fatal("raw pre-mirror ID became unreadable")
	}
	if err := provider.Delete(t.Context(), old.ID); err != nil {
		t.Fatal(err)
	}
	if err := provider.Delete(t.Context(), file.ID); err != nil {
		t.Fatal(err)
	}
	if stored, err := os.ReadDir(primaryRoot); err != nil || len(stored) != 0 {
		t.Fatal("deleting raw and composed IDs retained copies")
	}
	unknown, err := mirror.EncodeID([]mirror.Copy{{Target: "go-removed", ID: "go-x"}})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := provider.Get(t.Context(), unknown); !errors.Is(err, mirror.ErrUnknownTarget) {
		t.Fatal("unknown stored target was treated as mere absence")
	}
	if err := provider.Delete(t.Context(), unknown); !errors.Is(err, mirror.ErrUnknownTarget) {
		t.Fatal("deletion falsely succeeded for a removed storage target")
	}
	encoded, err := mirror.EncodeID([]mirror.Copy{{Target: "go-a", ID: "go-1"}, {Target: "go-b", ID: "go.2"}})
	if err != nil || encoded != "mir1."+base64.RawURLEncoding.EncodeToString([]byte(`[["go-a","go-1"],["go-b","go.2"]]`)) {
		t.Fatal("mirror wire encoding changed from TypeScript's ordered copy tuple format")
	}
}

func TestMirrorEncodesJavaScriptUnicodeIdentifiers(t *testing.T) {
	copies := []mirror.Copy{{Target: "go-a", ID: "go-<>&\u2028\u2029\\u2028-😀"}}
	jsonWire := "[[\"go-a\",\"go-<>&\u2028\u2029\\\\u2028-😀\"]]"
	want := "mir1." + base64.RawURLEncoding.EncodeToString([]byte(jsonWire))
	encoded, err := mirror.EncodeID(copies)
	decoded, ok := mirror.ParseID(want)
	if err != nil || encoded != want || !ok || len(decoded) != 1 || decoded[0] != copies[0] {
		t.Fatal("mirror ID did not round-trip the same Unicode and escaped backslash bytes as TypeScript")
	}
}

func TestMirrorTargetPanicKeepsRequiredRollbackAndOptionalIsolation(t *testing.T) {
	for _, scope := range []struct {
		name     string
		optional bool
	}{{"required", false}, {"optional", true}} {
		t.Run(scope.name, func(t *testing.T) {
			store, directory := localStorage(t)
			committed := make(chan struct{})
			primary := overrideUpload{Provider: store, write: func(ctx context.Context, in uploads.Input) (uploads.File, error) {
				file, err := store.Upload(ctx, in)
				close(committed)
				return file, err
			}}
			failed := overrideUpload{Provider: store, write: func(context.Context, uploads.Input) (uploads.File, error) {
				<-committed
				panic("go-private-target-diagnostic")
			}}
			var observed []mirror.Failure
			provider, err := mirror.New(mirror.Config{Targets: []mirror.Target{{Name: "go-owned", Storage: primary},
				{Name: "go-failure", Storage: failed, Optional: scope.optional}}, TempDir: t.TempDir(),
				OnTargetFailure: func(failure mirror.Failure) { observed = append(observed, failure) }})
			if err != nil {
				t.Fatal(err)
			}
			file, err := provider.Upload(t.Context(), uploads.Input{Body: strings.NewReader("go-upload"), Filename: "go-fixture.txt", MIMEType: "text/plain"})
			entries, readErr := os.ReadDir(directory)
			if readErr != nil || len(observed) != 1 || observed[0].Operation != "upload" || observed[0].Target != "go-failure" ||
				strings.Contains(observed[0].Error(), "go-private-target-diagnostic") {
				t.Fatal("the target failure lost its safe operation and scope")
			}
			if scope.optional {
				copies, ok := mirror.ParseID(file.ID)
				if err != nil || len(entries) != 1 || !ok || len(copies) != 1 || copies[0].Target != "go-owned" {
					t.Fatal("a panicking optional target changed the successful mirror copy")
				}
			} else if err == nil || file.ID != "" || len(entries) != 0 || strings.Contains(err.Error(), "go-private-target-diagnostic") {
				t.Fatal("a panicking required target did not roll back the known successful copy")
			}
		})
	}
}

func TestMirrorMinIOAndFilesystemLive(t *testing.T) {
	local, _ := localStorage(t)
	remote := uploadtest.OpenMinIO(t, "mirror", 131072)
	provider, err := mirror.New(mirror.Config{Targets: []mirror.Target{{Name: "go-local", Storage: local}, {Name: "go-minio", Storage: remote.Storage}}, TempDir: t.TempDir()})
	if err != nil {
		t.Fatal(err)
	}
	ctx := t.Context()
	const text = "go-mirror-local-and-object-store"
	file, err := provider.Upload(ctx, uploads.Input{Body: strings.NewReader(text), Field: "go-fixture", Filename: "go-file.txt", MIMEType: "text/plain"})
	if err != nil || !file.Uploaded || file.Size != int64(len(text)) || len(provider.Targets()) != 2 {
		t.Fatalf("live mirror did not store both target copies: %v", err)
	}
	locations, err := provider.Locate(ctx, file.ID)
	if err != nil || len(locations) != 2 || locations[0].Present == nil || !*locations[0].Present || locations[1].Present == nil || !*locations[1].Present {
		t.Fatal("local stat and MinIO head did not agree with the mirror descriptor")
	}
	wire, err := json.Marshal(locations)
	if err != nil || strings.Count(string(wire), `"present":true`) != 2 {
		t.Fatal("mirror copy locations use an incorrect wire shape")
	}
	if err := local.Delete(ctx, locations[0].ID); err != nil {
		t.Fatal(err)
	}
	reader, err := provider.Get(ctx, file.ID)
	if err != nil {
		t.Fatal("mirror failed to fall through to live MinIO")
	}
	data, err := io.ReadAll(reader)
	_ = reader.Close()
	if err != nil || string(data) != text {
		t.Fatal("fallback copy did not preserve the uploaded file")
	}
	if err := provider.Delete(ctx, file.ID); err != nil {
		t.Fatal(err)
	}
	locations, err = provider.Locate(ctx, file.ID)
	if err != nil || len(locations) != 2 || locations[0].Present == nil || *locations[0].Present || locations[1].Present == nil || *locations[1].Present {
		t.Fatal("mirror deletion left an object or did not distinguish missing files")
	}
}
