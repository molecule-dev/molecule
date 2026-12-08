package gitworkspace

import (
	"context"
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"slices"
	"strings"
)

func CheckpointRepo(ctx context.Context, run Exec, repoPath, message string) (string, error) {
	if !filepath.IsAbs(repoPath) || strings.TrimSpace(message) == "" || strings.ContainsRune(message, 0) {
		return "", ErrInput
	}
	resolved, err := filepath.EvalSymlinks(repoPath)
	if err != nil {
		return "", ErrInput
	}
	return checkpointRepo(ctx, run, resolved, resolved, message)
}

func checkpointRepo(ctx context.Context, run Exec, workspace, directory, message string) (string, error) {
	layout, err := inspectLayout(ctx, run, workspace, directory)
	if err != nil {
		return "", err
	}
	if layout.bare {
		return "", ErrInput
	}
	for _, marker := range []string{"MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "REBASE_HEAD", "rebase-merge", "rebase-apply", "sequencer", "BISECT_START"} {
		name, err := run.git(ctx, directory, "rev-parse", "--path-format=absolute", "--git-path", marker)
		if err != nil {
			return "", err
		}
		path := strings.TrimSuffix(name, "\n")
		if !filepath.IsAbs(path) || !within(workspace, path) {
			return "", ErrGit
		}
		if _, err := os.Lstat(path); err == nil {
			return "", ErrBusy
		} else if !errors.Is(err, fs.ErrNotExist) {
			return "", ErrGit
		}
	}
	status, err := statusPorcelain(ctx, run, directory, layout)
	if err != nil || status == "" {
		return "", err
	}
	args, err := workingTreeArgs(ctx, run, directory, layout)
	if err != nil {
		return "", err
	}
	if _, err := run.git(ctx, directory, append(slices.Clone(args), "add", "-A", "--")...); err != nil {
		return "", err
	}
	staged, err := run.allowFailure(ctx, directory, append(slices.Clone(args), "diff", "--cached", "--quiet", "--no-ext-diff", "--no-textconv", "--")...)
	if err != nil || staged.ExitCode == 0 {
		return "", err
	}
	if staged.ExitCode != 1 {
		return "", &CommandError{Command: "diff", ExitCode: staged.ExitCode}
	}
	for key, defaultValue := range map[string]string{"user.name": "Molecule Archive", "user.email": "archive@users.noreply.molecule.dev"} {
		current, err := run.allowFailure(ctx, directory, "config", "--get", key)
		if err != nil {
			return "", err
		}
		if current.ExitCode != 0 && current.ExitCode != 1 {
			return "", &CommandError{Command: "config", ExitCode: current.ExitCode}
		}
		if strings.TrimSpace(current.Stdout) == "" {
			args = append(args, "-c", key+"="+defaultValue)
		}
	}
	args = append(args, "-c", "commit.gpgsign=false", "commit", "--no-verify", "--no-gpg-sign", "-m", message)
	if _, err := run.git(ctx, directory, args...); err != nil {
		return "", err
	}
	head, _, err := resolveHead(ctx, run, directory)
	return head, err
}
