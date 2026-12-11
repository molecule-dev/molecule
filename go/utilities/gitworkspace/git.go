// Package gitworkspace discovers and archives independent Git repositories in a workspace.
package gitworkspace

import (
	"context"
	"errors"
	"fmt"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
)

var (
	ErrInput       = errors.New("git workspace: invalid input")
	ErrGit         = errors.New("git workspace: Git command failed")
	ErrEmpty       = errors.New("git workspace: repository has no refs or HEAD")
	ErrCorrupt     = errors.New("git workspace: bundle failed verification")
	ErrBusy        = errors.New("git workspace: repository has an unfinished operation")
	ErrDestination = errors.New("git workspace: destination is not empty")
)

type Result struct {
	Stdout   string
	Stderr   string
	ExitCode int
}

// Exec runs Git with argv and a working directory. A nonzero Git exit code is a result.
type Exec func(ctx context.Context, directory string, args []string) (Result, error)

var safeConfig = []string{
	"-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false",
	"-c", "core.excludesFile=/dev/null", "-c", "core.attributesFile=/dev/null",
	"-c", "status.showUntrackedFiles=all", "-c", "core.quotePath=false",
	"-c", "core.ignorecase=false", "-c", "core.precomposeUnicode=false",
	"-c", "diff.ignoreSubmodules=none", "-c", "fetch.recurseSubmodules=false",
	"-c", "submodule.recurse=false", "-c", "protocol.ext.allow=never",
	"-c", "credential.helper=", "-c", "maintenance.auto=false", "-c", "gc.auto=0",
}

type CommandError struct {
	Command  string
	ExitCode int
}

func (e *CommandError) Error() string {
	return fmt.Sprintf("%s (%s, exit %d)", ErrGit, e.Command, e.ExitCode)
}

func (e *CommandError) Unwrap() error { return ErrGit }

func (run Exec) allowFailure(ctx context.Context, directory string, args ...string) (Result, error) {
	if run == nil || !filepath.IsAbs(directory) || len(args) == 0 {
		return Result{}, ErrInput
	}
	if err := ctx.Err(); err != nil {
		return Result{}, err
	}
	result, err := run(ctx, directory, slices.Concat(safeConfig, args))
	if ctx.Err() != nil {
		return Result{}, ctx.Err()
	}
	if err != nil {
		return Result{}, ErrGit
	}
	return result, nil
}

func (run Exec) git(ctx context.Context, directory string, args ...string) (string, error) {
	result, err := run.allowFailure(ctx, directory, args...)
	if err != nil {
		return "", err
	}
	if result.ExitCode != 0 {
		command := args[0]
		if command == "-c" {
			command = "configured command"
		}
		return "", &CommandError{Command: command, ExitCode: result.ExitCode}
	}
	return result.Stdout, nil
}

var driverSyntax = regexp.MustCompile("^[A-Za-z0-9_-][A-Za-z0-9_.-]{0,127}$")
var objectSyntax = regexp.MustCompile("^([a-f0-9]{40}|[a-f0-9]{64})$")

func filterOverrides(ctx context.Context, run Exec, directory string) ([]string, error) {
	result, err := run.allowFailure(ctx, directory, "config", "--includes", "--null", "--name-only", "--get-regexp", "^filter\\..*\\.(clean|smudge|process|required)$")
	if err != nil {
		return nil, err
	}
	if result.ExitCode != 0 && result.ExitCode != 1 {
		return nil, &CommandError{Command: "config", ExitCode: result.ExitCode}
	}
	seen := make(map[string]bool)
	var overrides []string
	for item := range strings.SplitSeq(result.Stdout, "\x00") {
		if item == "" {
			continue
		}
		variable := strings.TrimPrefix(item, "filter.")
		end := strings.LastIndexByte(variable, '.')
		if end <= 0 || !driverSyntax.MatchString(variable[:end]) {
			return nil, ErrInput
		}
		driver := variable[:end]
		if seen[driver] {
			continue
		}
		seen[driver] = true
		for _, attribute := range []string{"clean=", "smudge=", "process=", "required=false"} {
			overrides = append(overrides, "-c", "filter."+driver+"."+attribute)
		}
	}
	return overrides, nil
}

func resolveHead(ctx context.Context, run Exec, directory string) (head, branch string, err error) {
	commit, err := run.allowFailure(ctx, directory, "rev-parse", "--verify", "--quiet", "HEAD^{commit}")
	if err != nil {
		return "", "", err
	}
	if commit.ExitCode == 0 {
		head = strings.TrimSpace(commit.Stdout)
		if !objectSyntax.MatchString(head) {
			return "", "", ErrGit
		}
	} else if commit.ExitCode != 1 {
		return "", "", &CommandError{Command: "rev-parse", ExitCode: commit.ExitCode}
	}
	symbolic, err := run.allowFailure(ctx, directory, "symbolic-ref", "-q", "HEAD")
	if err != nil {
		return "", "", err
	}
	if symbolic.ExitCode == 0 {
		value := strings.TrimSpace(symbolic.Stdout)
		if !strings.HasPrefix(value, "refs/heads/") {
			return "", "", ErrGit
		}
		branch = strings.TrimPrefix(value, "refs/heads/")
	} else if symbolic.ExitCode != 1 {
		return "", "", &CommandError{Command: "symbolic-ref", ExitCode: symbolic.ExitCode}
	}
	if head == "" && branch == "" {
		return "", "", ErrGit
	}
	return head, branch, nil
}

func within(root, target string) bool {
	ref, err := filepath.Rel(root, target)
	return err == nil && !filepath.IsAbs(ref) && ref != ".." && !strings.HasPrefix(ref, ".."+string(filepath.Separator))
}
