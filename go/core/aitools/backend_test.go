package aitools

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/core/codesandbox"
)

func TestCreateLocalBackendCRUDAndExec(t *testing.T) {
	ctx := context.Background()
	root := t.TempDir()
	backend := CreateLocalBackend(root)

	if backend.ProjectRoot() != root {
		t.Fatalf("ProjectRoot() = %q, want %q", backend.ProjectRoot(), root)
	}
	if !backend.HostFS() {
		t.Fatalf("HostFS() = false, want true")
	}

	nested := filepath.Join(root, "sub", "hello.txt")
	if err := backend.WriteFile(ctx, nested, "hello world\n"); err != nil {
		t.Fatalf("WriteFile failed: %v", err)
	}
	got, err := backend.ReadFile(ctx, nested)
	if err != nil || got != "hello world\n" {
		t.Fatalf("ReadFile = (%q, %v), want (%q, nil)", got, err, "hello world\n")
	}

	entries, err := backend.ReadDir(ctx, root)
	if err != nil {
		t.Fatalf("ReadDir failed: %v", err)
	}
	if len(entries) != 1 || entries[0].Name != "sub" || entries[0].Type != "directory" {
		t.Fatalf("unexpected ReadDir entries: %+v", entries)
	}

	res, err := backend.Run(ctx, "printf 'ok:%s' \"$PWD\"", &ExecOptions{Cwd: filepath.Join(root, "sub"), Timeout: 5_000})
	if err != nil {
		t.Fatalf("Run failed: %v", err)
	}
	if res.ExitCode != 0 || !strings.HasSuffix(res.Stdout, "/sub") {
		t.Fatalf("unexpected Run result: %+v", res)
	}

	// Non-zero exit code preserves stderr and exit code without returning an error.
	resErr, err := backend.Run(ctx, "echo err-msg >&2; exit 7", &ExecOptions{Timeout: 5_000})
	if err != nil {
		t.Fatalf("Run non-zero returned error: %v", err)
	}
	if resErr.ExitCode != 7 || !strings.Contains(resErr.Stderr, "err-msg") {
		t.Fatalf("unexpected non-zero Run result: %+v", resErr)
	}

	// BudgetMS enforces timeout and returns exit code 124.
	resTimeout, err := backend.Run(ctx, "sleep 5", &ExecOptions{BudgetMS: 120, Timeout: 5_000})
	if err != nil {
		t.Fatalf("Run budget timeout returned error: %v", err)
	}
	if resTimeout.ExitCode != 124 {
		t.Fatalf("expected exit 124 on budget overrun, got %+v", resTimeout)
	}

	if err := backend.DeleteFile(ctx, nested); err != nil {
		t.Fatalf("DeleteFile failed: %v", err)
	}
	if _, err := os.Stat(nested); !os.IsNotExist(err) {
		t.Fatalf("expected file to be deleted, stat err=%v", err)
	}
}

type stubCodeSandbox struct {
	mu       sync.Mutex
	files    map[string][]byte
	dirs     map[string][]codesandbox.DirEntry
	commands []string
	execFn   func(ctx context.Context, command string, opts codesandbox.ExecOptions) (codesandbox.ExecResult, error)
}

func (s *stubCodeSandbox) ID() string                                     { return "sb-test" }
func (s *stubCodeSandbox) PreviewURL(int) (string, error)                 { return "http://127.0.0.1:4173", nil }
func (s *stubCodeSandbox) Sleep(context.Context) error                    { return nil }
func (s *stubCodeSandbox) Wake(context.Context) error                     { return nil }
func (s *stubCodeSandbox) KeepAlive(context.Context, time.Duration) error { return nil }
func (s *stubCodeSandbox) Exec(ctx context.Context, command string, opts codesandbox.ExecOptions) (codesandbox.ExecResult, error) {
	s.mu.Lock()
	s.commands = append(s.commands, command)
	fn := s.execFn
	s.mu.Unlock()
	if fn != nil {
		return fn(ctx, command, opts)
	}
	return codesandbox.ExecResult{Stdout: "", Stderr: "", ExitCode: 0}, nil
}
func (s *stubCodeSandbox) ReadFile(_ context.Context, path string) ([]byte, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	v, ok := s.files[path]
	if !ok {
		return nil, errors.New("No such file or directory")
	}
	return v, nil
}
func (s *stubCodeSandbox) WriteFile(_ context.Context, path string, content []byte) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.files == nil {
		s.files = make(map[string][]byte)
	}
	s.files[path] = content
	return nil
}
func (s *stubCodeSandbox) DeleteFile(_ context.Context, path string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	delete(s.files, path)
	return nil
}
func (s *stubCodeSandbox) ReadDir(_ context.Context, path string) ([]codesandbox.DirEntry, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if d, ok := s.dirs[path]; ok {
		return d, nil
	}
	return nil, errors.New("No such file or directory")
}

func TestCreateSandboxBackendAndFileOperations(t *testing.T) {
	ctx := context.Background()
	sb := &stubCodeSandbox{
		files: map[string][]byte{"/workspace/app.ts": []byte("export const x = 1\n")},
		dirs: map[string][]codesandbox.DirEntry{
			"/workspace": {
				{Name: "app.ts", Directory: false},
				{Name: "src", Directory: true},
			},
		},
	}

	var seenCmd string
	var seenTimeout time.Duration
	sb.execFn = func(_ context.Context, command string, opts codesandbox.ExecOptions) (codesandbox.ExecResult, error) {
		seenCmd = command
		seenTimeout = opts.Timeout
		return codesandbox.ExecResult{Stdout: "ran\n", Stderr: "", ExitCode: 0}, nil
	}

	backend := CreateSandboxBackend(sb, "/workspace")
	if backend.ProjectRoot() != "/workspace" || backend.HostFS() {
		t.Fatalf("unexpected sandbox backend metadata: root=%q hostFS=%v", backend.ProjectRoot(), backend.HostFS())
	}
	got, err := backend.ReadFile(ctx, "/workspace/app.ts")
	if err != nil || got != "export const x = 1\n" {
		t.Fatalf("ReadFile = (%q, %v)", got, err)
	}
	entries, err := backend.ReadDir(ctx, "/workspace")
	if err != nil || len(entries) != 2 || entries[1].Type != "directory" {
		t.Fatalf("ReadDir = (%+v, %v)", entries, err)
	}

	res, err := backend.Run(ctx, "echo hi", &ExecOptions{Cwd: "/workspace/my dir", BudgetMS: 3500, Timeout: 10_000})
	if err != nil || res.Stdout != "ran\n" {
		t.Fatalf("Run = (%+v, %v)", res, err)
	}
	if !strings.Contains(seenCmd, "/workspace/my dir") || !strings.Contains(seenCmd, "timeout -k 5 4") {
		t.Fatalf("expected cwd quote and timeout wrapper in %q", seenCmd)
	}
	if seenTimeout != 10*time.Second {
		t.Fatalf("expected timeout 10s, got %v", seenTimeout)
	}

	// Test SandboxFileOperations against a real local shell on temp dir to verify JSON protocol end-to-end.
	tmp := t.TempDir()
	local := CreateLocalBackend(tmp)
	target := filepath.Join(tmp, "sample.mjs")
	if err := os.WriteFile(target, []byte("export const n = 42\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	ops := SandboxFileOperations(local)

	// 1. ReadFileForUpdate succeeds on regular text file and arms ReplaceFileAndCheck.
	rfu, err := ops.ReadFileForUpdate(ctx, target, tmp)
	if err != nil {
		t.Fatalf("ReadFileForUpdate failed: %v", err)
	}
	if !rfu.ContentSet || rfu.Content == nil || *rfu.Content != "export const n = 42\n" {
		t.Fatalf("unexpected ReadFileForUpdate result: %+v", rfu)
	}

	// 2. ReplaceFileAndCheck refuses paths escaping symlinkRoot before writing.
	outsideTarget := filepath.Join(tmp, "escape.mjs")
	outsideDir := t.TempDir()
	outsideFile := filepath.Join(outsideDir, "secret.mjs")
	_ = os.WriteFile(outsideFile, []byte("secret"), 0o600)
	_ = os.Symlink(outsideFile, outsideTarget)
	repRefused, err := ops.ReplaceFileAndCheck(ctx, outsideTarget, "hacked", "", tmp)
	if err != nil {
		t.Fatalf("ReplaceFileAndCheck outside failed: %v", err)
	}
	if repRefused == nil || !repRefused.Refused {
		t.Fatalf("expected ReplaceFileAndCheck to refuse symlink escape, got %+v", repRefused)
	}
	stillSecret, _ := os.ReadFile(outsideFile)
	if string(stillSecret) != "secret" {
		t.Fatalf("outside file was modified despite refusal: %q", string(stillSecret))
	}

	// 3. ReplaceFileAndCheck writes and runs parse check in one round trip.
	repOK, err := ops.ReplaceFileAndCheck(ctx, target, "export const n = 99\n", ParseCheckCommand(target), tmp)
	if err != nil {
		t.Fatalf("ReplaceFileAndCheck valid failed: %v", err)
	}
	if repOK == nil || repOK.Refused || repOK.OldContent == nil || *repOK.OldContent != "export const n = 42\n" {
		t.Fatalf("unexpected ReplaceFileAndCheck result: %+v", repOK)
	}
	if repOK.Check == nil || repOK.Check.ExitCode != 0 {
		t.Fatalf("expected parse check exit 0, got %+v", repOK.Check)
	}

	// 4. WriteFileAndCheck writes and catches syntax error.
	badCheck, err := ops.WriteFileAndCheck(ctx, target, "export const broken = (\n", ParseCheckCommand(target))
	if err != nil {
		t.Fatalf("WriteFileAndCheck failed: %v", err)
	}
	if badCheck == nil || badCheck.ExitCode == 0 {
		t.Fatalf("expected non-zero parse check on invalid JS, got %+v", badCheck)
	}

	// 5. RetainPlaywrightArtifacts returns report unchanged when there are no attachments,
	//    and copies valid attachments via node into a per-call directory.
	emptyReport := PlaywrightRunReport{Status: PlaywrightReportComplete, Path: filepath.Join(tmp, "rep.json"), Failures: []PlaywrightReportTest{}}
	if gotRep := RetainPlaywrightArtifacts(ctx, local, emptyReport); gotRep.ArtifactRetention != nil {
		t.Fatalf("expected no retention metadata for zero attachments, got %+v", gotRep.ArtifactRetention)
	}

	attSrc := filepath.Join(tmp, "trace.txt")
	_ = os.WriteFile(attSrc, []byte("trace-body"), 0o600)
	repWithAtt := PlaywrightRunReport{
		Status: PlaywrightReportComplete,
		Path:   filepath.Join(tmp, "run.playwright.json"),
		Failures: []PlaywrightReportTest{{
			File:        "a.spec.ts",
			Title:       "fails",
			Status:      "unexpected",
			TitlePath:   []string{"fails"},
			Attachments: []PlaywrightReportAttachment{{Name: "trace", Path: attSrc}},
		}},
	}
	retained := RetainPlaywrightArtifacts(ctx, local, repWithAtt)
	if retained.ArtifactRetention == nil || retained.ArtifactRetention.Status != "retained" {
		raw, _ := json.Marshal(retained)
		t.Fatalf("expected retained attachments, got %s", string(raw))
	}
	if len(retained.Failures[0].Attachments) != 1 || retained.Failures[0].Attachments[0].Path == attSrc {
		t.Fatalf("expected copied attachment path, got %+v", retained.Failures[0].Attachments)
	}
	copiedBytes, err := os.ReadFile(retained.Failures[0].Attachments[0].Path)
	if err != nil || string(copiedBytes) != "trace-body" {
		t.Fatalf("copied attachment content mismatch: (%q, %v)", string(copiedBytes), err)
	}
}
