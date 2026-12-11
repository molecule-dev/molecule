package gitworkspace

import (
	"context"
	"errors"
	"fmt"
	"io/fs"
	"maps"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
)

func BundleRepo(ctx context.Context, run Exec, repoPath, bundlePath string) error {
	if !filepath.IsAbs(repoPath) || !filepath.IsAbs(bundlePath) {
		return ErrInput
	}
	head, _, err := resolveHead(ctx, run, repoPath)
	if err != nil {
		return err
	}
	if head == "" {
		refs, err := run.git(ctx, repoPath, "for-each-ref", "--count=1", "--format=%(refname)", "refs/")
		if err != nil {
			return err
		}
		if strings.TrimSpace(refs) == "" {
			return ErrEmpty
		}
	}
	temp, err := os.CreateTemp(filepath.Dir(bundlePath), ".molecule-bundle-*")
	if err != nil {
		return fmt.Errorf("%w: could not reserve an archive path", ErrDestination)
	}
	defer os.Remove(temp.Name())
	if err := temp.Close(); err != nil {
		return ErrDestination
	}
	args := []string{"bundle", "create", "--", temp.Name(), "--all"}
	if head != "" {
		args = append(args, "HEAD")
	}
	if _, err := run.git(ctx, repoPath, args...); err != nil {
		return err
	}
	if err := os.Rename(temp.Name(), bundlePath); err != nil {
		return ErrDestination
	}
	return nil
}

// VerifyBundle checks the header relative to the supplied Git repository.
// Use VerifyBundleRestorable when checking that all packed objects can be restored.
func VerifyBundle(ctx context.Context, run Exec, repoPath, bundlePath string) bool {
	if !filepath.IsAbs(bundlePath) {
		return false
	}
	_, err := run.git(ctx, repoPath, "bundle", "verify", "--", bundlePath)
	return err == nil
}

func VerifyBundleRestorable(ctx context.Context, run Exec, bundlePath, destination string) bool {
	return RestoreRepo(ctx, run, bundlePath, destination, RestoreOptions{}) == nil
}

type RestoreOptions struct {
	HeadBranch   string
	DetachedHead bool
	Bare         bool
}

func RestoreRepo(ctx context.Context, run Exec, bundlePath, destination string, options RestoreOptions) error {
	if !filepath.IsAbs(bundlePath) || !filepath.IsAbs(destination) || options.HeadBranch != "" && options.DetachedHead {
		return ErrInput
	}
	if err := emptyDestination(destination); err != nil {
		return err
	}
	directory := filepath.Dir(destination)
	bundleRefs, err := listBundleRefs(ctx, run, directory, bundlePath)
	if err != nil {
		return err
	}
	stage, err := os.MkdirTemp(directory, ".molecule-restore-*")
	if err != nil {
		return ErrDestination
	}
	defer os.RemoveAll(stage)
	initArgs := []string{"init", "--quiet", "--initial-branch=molecule-unborn", "--template="}
	for _, hash := range bundleRefs {
		if len(hash) == 64 {
			initArgs = append(initArgs, "--object-format=sha256")
		}
		break
	}
	if options.Bare {
		initArgs = append(initArgs, "--bare")
	}
	if _, err := run.git(ctx, stage, initArgs...); err != nil {
		return err
	}
	if _, err := run.git(ctx, stage, "bundle", "unbundle", "--", bundlePath); err != nil {
		return errors.Join(ErrCorrupt, err)
	}
	head := bundleRefs["HEAD"]
	delete(bundleRefs, "HEAD")
	for _, name := range slices.Sorted(maps.Keys(bundleRefs)) {
		if !strings.HasPrefix(name, "refs/") {
			return ErrCorrupt
		}
		if _, err := run.git(ctx, stage, "check-ref-format", name); err != nil {
			return ErrCorrupt
		}
		if _, err := run.git(ctx, stage, "update-ref", "--no-deref", name, bundleRefs[name]); err != nil {
			return errors.Join(ErrCorrupt, err)
		}
	}
	if err := restoreHead(ctx, run, stage, head, bundleRefs, options); err != nil {
		return err
	}
	if err := emptyDestination(destination); err != nil {
		return err
	}
	if err := os.Rename(stage, destination); err != nil {
		return ErrDestination
	}
	return nil
}

func listBundleRefs(ctx context.Context, run Exec, directory, bundlePath string) (map[string]string, error) {
	body, err := run.git(ctx, directory, "bundle", "list-heads", "--", bundlePath)
	if err != nil {
		return nil, errors.Join(ErrCorrupt, err)
	}
	result := make(map[string]string)
	size := 0
	for line := range strings.SplitSeq(body, "\n") {
		if line == "" {
			continue
		}
		hash, name, ok := strings.Cut(line, " ")
		if !ok || !objectSyntax.MatchString(hash) || strings.ContainsAny(name, "\t\r\x00 ") || name == "" ||
			result[name] != "" || size != 0 && len(hash) != size {
			return nil, ErrCorrupt
		}
		size = len(hash)
		result[name] = hash
	}
	if len(result) == 0 {
		return nil, ErrCorrupt
	}
	return result, nil
}

func restoreHead(ctx context.Context, run Exec, stage, head string, refs map[string]string, options RestoreOptions) error {
	var branch string
	if options.HeadBranch != "" {
		branch = options.HeadBranch
		if !strings.HasPrefix(branch, "refs/heads/") {
			branch = "refs/heads/" + branch
		}
		if _, err := run.git(ctx, stage, "check-ref-format", branch); err != nil {
			return ErrInput
		}
		if head != "" && refs[branch] == "" {
			return ErrInput
		}
		if head == "" && refs[branch] != "" {
			return ErrInput
		}
	} else if options.DetachedHead {
		if head == "" {
			return ErrInput
		}
	} else if head != "" {
		for _, name := range slices.Sorted(maps.Keys(refs)) {
			if strings.HasPrefix(name, "refs/heads/") && refs[name] == head {
				branch = name
				break
			}
		}
	} else {
		branch = "refs/heads/molecule-unborn"
		for i := 2; refs[branch] != ""; i++ {
			branch = "refs/heads/molecule-unborn-" + strconv.Itoa(i)
		}
	}
	if branch != "" {
		if _, err := run.git(ctx, stage, "symbolic-ref", "HEAD", branch); err != nil {
			return err
		}
	} else if _, err := run.git(ctx, stage, "update-ref", "--no-deref", "HEAD", head); err != nil {
		return errors.Join(ErrCorrupt, err)
	}
	if !options.Bare && (head != "" || refs[branch] != "") {
		if _, err := run.git(ctx, stage, "reset", "--hard", "--no-recurse-submodules"); err != nil {
			return errors.Join(ErrCorrupt, err)
		}
	}
	return nil
}

func emptyDestination(path string) error {
	stat, err := os.Lstat(path)
	if errors.Is(err, fs.ErrNotExist) {
		return nil
	}
	if err != nil || !stat.IsDir() {
		return ErrDestination
	}
	entries, err := os.ReadDir(path)
	if err != nil || len(entries) != 0 {
		return ErrDestination
	}
	return nil
}
