package gitworkspace

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

func TestGitWorkspacePublicReportRedactsRemotes(t *testing.T) {
	const secret = "go-fixture-credential"
	endpoint := url.URL{Scheme: "https", Host: "example.test", Path: "/go-fixture.git",
		User: url.UserPassword("go-tool", secret), RawQuery: "go-fixture=" + secret, Fragment: secret}
	remote := Remote{Name: "origin", URL: endpoint.String()}
	fixture := Discovery{Repos: []Repository{{Path: "go-fixture", Branch: "main", Remotes: []Remote{remote},
		RemotesContainingHead: []string{}}}, Unreadable: []Unreadable{{Path: "go-hidden", Reason: SkippedDirectory + ": skipped"}}}
	encoded, err := json.Marshal(fixture)
	if err != nil || strings.Contains(string(encoded), secret) || strings.Contains(fmt.Sprintf("%+v %#v", remote, remote), secret) ||
		!strings.Contains(string(encoded), `"url":"https://example.test/go-fixture.git"`) ||
		!strings.Contains(string(encoded), `"headSha":null`) || !strings.Contains(string(encoded), `"branch":"main"`) ||
		fixture.Unreadable[0].ReasonCode() != SkippedDirectory {
		t.Fatal("Git workspace discovery changed its public shape or exposed remote credentials")
	}
	var report ReconstructionReport
	report.report(HeadMismatch, "go-fixture", "head differs")
	encoded, err = json.Marshal(report)
	if err != nil || string(encoded) != `{"ok":false,"mismatches":[{"kind":"head-mismatch","path":"go-fixture","detail":"head differs"}],"checkedRepos":0}` {
		t.Fatal("Git reconstruction reports did not preserve the public diagnostic shape")
	}
	defaults := DefaultSkipDirectories()
	defaults[0] = "go-mutated"
	if DefaultSkipDirectories()[0] == "go-mutated" {
		t.Fatal("default Git discovery exclusions were mutable by callers")
	}
}

func localGit(t *testing.T, optional bool) Exec {
	t.Helper()
	git, err := exec.LookPath("git")
	if err != nil {
		if optional {
			t.Skip("requires local Git")
		}
		t.Fatal("git is unavailable")
	}
	home := t.TempDir()
	return func(ctx context.Context, directory string, args []string) (Result, error) {
		command := exec.CommandContext(ctx, git, args...)
		command.Dir = directory
		command.Env = []string{
			"PATH=" + os.Getenv("PATH"), "HOME=" + home, "XDG_CONFIG_HOME=" + home,
			"GIT_CONFIG_NOSYSTEM=1", "GIT_TERMINAL_PROMPT=0", "LC_ALL=C",
		}
		var stderr strings.Builder
		command.Stderr = &stderr
		out, err := command.Output()
		if err == nil {
			return Result{Stdout: string(out), Stderr: stderr.String()}, nil
		}
		var exit *exec.ExitError
		if errors.As(err, &exit) {
			return Result{Stdout: string(out), Stderr: stderr.String(), ExitCode: exit.ExitCode()}, nil
		}
		return Result{}, err
	}
}

type fixture struct {
	t   *testing.T
	run Exec
}

func (f fixture) git(path string, args ...string) string {
	f.t.Helper()
	result, err := f.run(f.t.Context(), path, args)
	if err != nil || result.ExitCode != 0 {
		f.t.Fatalf("could not run fixture Git operation %s: %v, %s", args[0], err, result.Stderr)
	}
	return strings.TrimSuffix(result.Stdout, "\n")
}

func (f fixture) mkdir(path string) {
	f.t.Helper()
	if err := os.Mkdir(path, 0700); err != nil {
		f.t.Fatal(err)
	}
}

func (f fixture) write(path, data string, mode os.FileMode) {
	f.t.Helper()
	if err := os.WriteFile(path, []byte(data), mode); err != nil {
		f.t.Fatal(err)
	}
}

func (f fixture) checkpoint(path string) string {
	f.t.Helper()
	head, err := CheckpointRepo(f.t.Context(), f.run, path, "Go archive fixture checkpoint")
	if err != nil || head == "" {
		f.t.Fatalf("fixture checkpoint failed: %v", err)
	}
	return head
}

func TestLivePolyrepoReconstruction(t *testing.T) {
	if os.Getenv("MOLECULE_TEST_GIT_WORKSPACE") != "1" {
		t.Skip("set MOLECULE_TEST_GIT_WORKSPACE=1 to run actual Git bundle and restore")
	}
	f := fixture{t: t, run: localGit(t, false)}
	ctx := t.Context()
	workspace, scratch, outside := filepath.Join(t.TempDir(), "go-workspace"), t.TempDir(), t.TempDir()
	f.mkdir(workspace)
	f.git(workspace, "init", "-q", "-b", "go-main")
	f.git(workspace, "config", "status.showUntrackedFiles", "no")
	f.git(workspace, "config", "filter.fixture.required", "true")
	f.git(workspace, "config", "filter.fixture.clean", "/bin/false")
	f.write(filepath.Join(workspace, ".gitattributes"), "go-app.txt filter=fixture\n", 0600)
	f.write(filepath.Join(workspace, ".gitignore"), "/go-service/\n/go-mirror.git/\n", 0600)
	f.write(filepath.Join(workspace, "go-app.txt"), "go-source\n", 0600)
	f.write(filepath.Join(workspace, "go-run.sh"), "#!/bin/sh\n", 0700)
	if err := os.Symlink("go-app.txt", filepath.Join(workspace, "go-link")); err != nil {
		t.Fatal(err)
	}
	rootHead := f.checkpoint(workspace)
	if output, err := CheckpointRepo(ctx, f.run, workspace, "No working tree changes"); err != nil || output != "" {
		t.Fatalf("clean checkpoint unexpectedly made a change: %v", err)
	}
	f.git(workspace, "tag", "go-release")
	service := filepath.Join(workspace, "go-service")
	f.mkdir(service)
	f.git(service, "init", "-q", "-b", "go-service-main", "--object-format=sha256")
	f.write(filepath.Join(service, "go-file with spaces"), "go-nested\n", 0600)
	serviceHead := f.checkpoint(service)
	if len(serviceHead) != 64 {
		t.Fatal("Git SHA-256 fixture did not use SHA-256 objects")
	}
	mirror := filepath.Join(workspace, "go-mirror.git")
	f.mkdir(mirror)
	f.git(mirror, "init", "-q", "-b", "go-main", "--bare")
	external := filepath.Join(outside, "go-offsite.git")
	f.mkdir(external)
	f.git(external, "init", "-q", "-b", "go-main", "--bare")
	for _, destination := range []string{mirror, external} {
		f.git(workspace, "push", "-q", destination, "go-main")
	}
	f.git(workspace, "remote", "add", "go-mirror", mirror)
	f.git(workspace, "remote", "add", "go-offsite", external)
	f.git(workspace, "fetch", "-q", "go-mirror")
	if HeadOnRemote(ctx, f.run, workspace, "go-mirror", workspace) || !HeadOnRemote(ctx, f.run, workspace, "go-offsite", workspace) {
		t.Fatal("offsite verification confused a workspace-local mirror and external storage")
	}
	inventory, err := DiscoverRepos(ctx, f.run, workspace, DiscoverOptions{})
	if err != nil || len(inventory.Repos) != 3 || len(inventory.Unreadable) != 0 {
		t.Fatalf("workspace discovery did not find all three repositories: %v, unreadable %v", err, inventory.Unreadable)
	}
	primary := inventory.Repos[0]
	if primary.Path != "." || primary.HeadSHA != rootHead || primary.Branch != "go-main" || primary.Dirty ||
		!primary.HeadOnRemoteTrackingRef || len(primary.RemotesContainingHead) != 1 || primary.RemotesContainingHead[0] != "go-mirror" {
		t.Fatal("discovery did not preserve root state or cached remote tracking")
	}
	var archives []ArchivedRepo
	for i, repository := range inventory.Repos {
		label := []string{"go-root.bundle", "go-mirror.bundle", "go-service.bundle"}[i]
		path := filepath.Join(workspace, filepath.FromSlash(repository.Path))
		bundle := filepath.Join(scratch, label)
		if err := BundleRepo(ctx, f.run, path, bundle); err != nil {
			t.Fatalf("bundle %s: %v", repository.Path, err)
		}
		if !VerifyBundle(ctx, f.run, path, bundle) {
			t.Fatalf("header for %s could not be verified", repository.Path)
		}
		archives = append(archives, ArchivedRepo{RepoPath: repository.Path, BundlePath: bundle})
	}
	report, err := VerifyWorkspaceReconstruction(ctx, f.run, workspace, archives, scratch)
	if err != nil || !report.OK || len(report.Mismatches) != 0 || report.CheckedRepos != 3 {
		t.Fatalf("workspace did not reconstruct: %+v, %v", report, err)
	}
	missing, err := VerifyWorkspaceReconstruction(ctx, f.run, workspace, archives[:1], scratch)
	if err != nil || missing.OK || !hasMismatch(missing, "unarchived-repo") {
		t.Fatalf("incomplete archive was accepted: %+v, %v", missing, err)
	}
	data, err := os.ReadFile(archives[0].BundlePath)
	if err != nil {
		t.Fatal(err)
	}
	corrupt, destination := filepath.Join(scratch, "go-corrupt.bundle"), filepath.Join(scratch, "go-corrupt-target")
	if err := os.WriteFile(corrupt, data[:len(data)-20], 0600); err != nil {
		t.Fatal(err)
	}
	if VerifyBundleRestorable(ctx, f.run, corrupt, destination) {
		t.Fatal("truncated pack restored successfully")
	}
	if _, err := os.Lstat(destination); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("a failed restore published a partial destination")
	}
	if !VerifyBundleRestorable(ctx, f.run, archives[0].BundlePath, destination) {
		t.Fatal("direct live restore failed")
	}
	if err := RestoreRepo(ctx, f.run, archives[0].BundlePath, destination, RestoreOptions{}); !errors.Is(err, ErrDestination) {
		t.Fatal("existing checkout did not block restoration")
	}
	// Git can refresh a same-second index entry here. Disable the deliberately
	// failing clean filter for this fixture command alone.
	f.git(workspace, "-c", "filter.fixture.required=false", "-c", "filter.fixture.clean=", "update-index", "--assume-unchanged", "--", "go-app.txt")
	f.write(filepath.Join(workspace, "go-app.txt"), "go-change\n", 0600)
	unsafe, err := VerifyWorkspaceReconstruction(ctx, f.run, workspace, archives, scratch)
	if err != nil || unsafe.OK || !hasMismatch(unsafe, "unattestable-content") || !hasMismatch(unsafe, "content-mismatch") {
		t.Fatalf("hidden working tree change was accepted: %+v, %v", unsafe, err)
	}
}

func hasMismatch(report ReconstructionReport, kind string) bool {
	for _, mismatch := range report.Mismatches {
		if mismatch.Kind == kind {
			return true
		}
	}
	return false
}

func TestLiveDetachedUnbornAndExcludedRepositories(t *testing.T) {
	f := fixture{t: t, run: localGit(t, true)}
	ctx := t.Context()
	root, scratch := t.TempDir(), t.TempDir()
	f.git(root, "init", "-q", "-b", "go-main")
	f.write(filepath.Join(root, "go-fixture"), "go-content\n", 0600)
	head := f.checkpoint(root)
	f.git(root, "checkout", "-q", "--detach")
	detached := filepath.Join(scratch, "go-detached.bundle")
	if err := BundleRepo(ctx, f.run, root, detached); err != nil {
		t.Fatal(err)
	}
	destination := filepath.Join(scratch, "go-restored-detached")
	if err := RestoreRepo(ctx, f.run, detached, destination, RestoreOptions{DetachedHead: true}); err != nil {
		t.Fatal(err)
	}
	if got, branch, err := resolveHead(ctx, f.run, destination); err != nil || got != head || branch != "" {
		t.Fatalf("detached state was not preserved: %v", err)
	}
	f.git(root, "symbolic-ref", "HEAD", "refs/heads/go-unborn")
	unborn := filepath.Join(scratch, "go-unborn.bundle")
	if err := BundleRepo(ctx, f.run, root, unborn); err != nil {
		t.Fatal(err)
	}
	destination = filepath.Join(scratch, "go-restored-unborn")
	if err := RestoreRepo(ctx, f.run, unborn, destination, RestoreOptions{HeadBranch: "go-unborn"}); err != nil {
		t.Fatal(err)
	}
	if got, branch, err := resolveHead(ctx, f.run, destination); err != nil || got != "" || branch != "go-unborn" ||
		f.git(destination, "rev-parse", "--verify", "refs/heads/go-main") != head {
		t.Fatalf("unborn HEAD or existing branch was not preserved: %v", err)
	}
	f.mkdir(filepath.Join(root, "node_modules"))
	hidden := filepath.Join(root, "node_modules", "go-hidden")
	f.mkdir(hidden)
	f.git(hidden, "init", "-q", "-b", "go-main")
	if err := os.Symlink(scratch, filepath.Join(root, "go-outside")); err != nil {
		t.Fatal(err)
	}
	inventory, err := DiscoverRepos(ctx, f.run, root, DiscoverOptions{})
	if err != nil || len(inventory.Repos) != 1 || len(inventory.Unreadable) != 2 {
		t.Fatalf("incomplete workspace enumeration was not reported: %+v, %v", inventory, err)
	}
}
