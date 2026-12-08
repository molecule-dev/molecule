package gitworkspace

import (
	"context"
	"crypto/sha1"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"hash"
	"io"
	"maps"
	"os"
	"path/filepath"
	"slices"
	"strings"
)

type ArchivedRepo struct {
	RepoPath   string `json:"repoPath"`
	BundlePath string `json:"bundlePath"`
}

type Mismatch struct {
	Kind   string `json:"kind"`
	Path   string `json:"path"`
	Detail string `json:"detail"`
}

const (
	UnarchivedRepo        = "unarchived-repo"
	UnverifiableRepo      = "unverifiable-repo"
	BundleUnrestorable    = "bundle-unrestorable"
	HeadMismatch          = "head-mismatch"
	RefMismatch           = "ref-mismatch"
	ContentMismatch       = "content-mismatch"
	UnattestableContent   = "unattestable-content"
	UncommittedWork       = "uncommitted-work"
	EnumerationIncomplete = "enumeration-incomplete"
)

type ReconstructionReport struct {
	OK           bool       `json:"ok"`
	Mismatches   []Mismatch `json:"mismatches"`
	CheckedRepos int        `json:"checkedRepos"`
}

func (r *ReconstructionReport) report(kind, path, detail string) {
	r.Mismatches = append(r.Mismatches, Mismatch{Kind: kind, Path: path, Detail: detail})
}

func VerifyWorkspaceReconstruction(ctx context.Context, run Exec, workspace string, archives []ArchivedRepo, scratch string) (ReconstructionReport, error) {
	report := ReconstructionReport{Mismatches: []Mismatch{}}
	if run == nil || !filepath.IsAbs(workspace) || !filepath.IsAbs(scratch) {
		return report, ErrInput
	}
	root, err := filepath.EvalSymlinks(workspace)
	if err != nil {
		return report, ErrInput
	}
	scratch, err = filepath.EvalSymlinks(scratch)
	if err != nil || within(root, scratch) {
		return report, ErrInput
	}
	discovery, err := DiscoverRepos(ctx, run, root, DiscoverOptions{})
	if err != nil {
		return report, err
	}
	for _, inaccessible := range discovery.Unreadable {
		report.report(EnumerationIncomplete, inaccessible.Path, inaccessible.Reason)
	}
	known := make(map[string]Repository, len(discovery.Repos))
	for _, repo := range discovery.Repos {
		known[repo.Path] = repo
	}
	stage, err := os.MkdirTemp(scratch, ".molecule-check-*")
	if err != nil {
		return report, ErrDestination
	}
	defer os.RemoveAll(stage)
	covered := make(map[string]bool, len(archives))
	for i, archived := range archives {
		if err := ctx.Err(); err != nil {
			return report, err
		}
		repo, exists := known[archived.RepoPath]
		if !exists || !filepath.IsAbs(archived.BundlePath) || covered[archived.RepoPath] {
			report.report(UnverifiableRepo, archived.RepoPath, "archive entry does not uniquely identify a discovered repository and bundle")
			continue
		}
		covered[archived.RepoPath] = true
		source := filepath.Join(root, filepath.FromSlash(repo.Path))
		destination := filepath.Join(stage, fmt.Sprintf("repo-%d", i))
		options := RestoreOptions{HeadBranch: repo.Branch, DetachedHead: repo.HeadSHA != "" && repo.Branch == "", Bare: repo.Bare}
		if err := RestoreRepo(ctx, run, archived.BundlePath, destination, options); err != nil {
			report.report(BundleUnrestorable, repo.Path, "bundle could not be completely restored")
			continue
		}
		compareRepos(ctx, run, repo, root, source, destination, &report)
	}
	for _, repo := range discovery.Repos {
		if covered[repo.Path] {
			continue
		}
		if repo.Bare && repo.HeadSHA == "" {
			source := filepath.Join(root, filepath.FromSlash(repo.Path))
			refs, err := readRefs(ctx, run, source)
			if err == nil && len(refs) == 0 {
				continue
			}
		}
		report.report(UnarchivedRepo, repo.Path, "discovered repository has no archive")
	}
	report.OK = len(report.Mismatches) == 0
	return report, ctx.Err()
}

func compareRepos(ctx context.Context, run Exec, repo Repository, workspace, source, copy string, report *ReconstructionReport) {
	sourceRefs, sourceErr := readRefs(ctx, run, source)
	copyRefs, copyErr := readRefs(ctx, run, copy)
	if sourceErr != nil || copyErr != nil {
		report.report(UnverifiableRepo, repo.Path, "source or reconstructed refs could not be read")
		return
	}
	sourceHead, sourceBranch, sourceErr := resolveHead(ctx, run, source)
	copyHead, copyBranch, copyErr := resolveHead(ctx, run, copy)
	if sourceErr != nil || copyErr != nil {
		report.report(UnverifiableRepo, repo.Path, "source or reconstructed HEAD could not be read")
		return
	}
	if sourceHead != copyHead || sourceBranch != copyBranch || sourceHead != repo.HeadSHA || sourceBranch != repo.Branch {
		report.report(HeadMismatch, repo.Path, "the current source and reconstructed branch or HEAD differ")
	}
	for _, ref := range slices.Sorted(maps.Keys(sourceRefs)) {
		if sourceRefs[ref] != copyRefs[ref] {
			report.report(RefMismatch, repo.Path, "archive is missing or differs at "+ref)
		}
	}
	for _, ref := range slices.Sorted(maps.Keys(copyRefs)) {
		if _, exists := sourceRefs[ref]; !exists {
			report.report(RefMismatch, repo.Path, "unexpected reconstructed ref "+ref)
		}
	}
	if repo.Bare {
		report.CheckedRepos++
		return
	}
	sourceIndex, sourceHidden, sourceErr := treeIndex(ctx, run, source)
	copyIndex, _, copyErr := treeIndex(ctx, run, copy)
	if sourceErr != nil || copyErr != nil {
		report.report(UnverifiableRepo, repo.Path, "source or reconstructed working tree could not be read")
		return
	}
	layout, err := inspectLayout(ctx, run, workspace, source)
	if err != nil {
		report.report(UnverifiableRepo, repo.Path, "source working tree layout could not be confirmed")
		return
	}
	status, err := statusPorcelain(ctx, run, source, layout)
	if err != nil {
		report.report(UnverifiableRepo, repo.Path, "source working tree status could not be confirmed")
		return
	}
	if repo.Dirty || status != "" {
		report.report(UncommittedWork, repo.Path, "working tree contains staged or uncommitted content")
	}
	for _, path := range sourceHidden {
		report.report(UnattestableContent, joined(repo.Path, path), "index hides working tree changes")
	}
	for _, path := range slices.Sorted(maps.Keys(sourceIndex)) {
		if sourceIndex[path] != copyIndex[path] {
			report.report(ContentMismatch, joined(repo.Path, path), "tracked path mode or indexed content differs")
		}
	}
	for _, path := range slices.Sorted(maps.Keys(copyIndex)) {
		if _, exists := sourceIndex[path]; !exists {
			report.report(ContentMismatch, joined(repo.Path, path), "unexpected tracked path in archive")
		}
	}
	root, sourceErr := os.OpenRoot(source)
	restored, copyErr := os.OpenRoot(copy)
	if sourceErr != nil || copyErr != nil {
		if root != nil {
			_ = root.Close()
		}
		if restored != nil {
			_ = restored.Close()
		}
		report.report(UnverifiableRepo, repo.Path, "could not open source or restored repository")
		return
	}
	defer root.Close()
	defer restored.Close()
	for _, path := range slices.Sorted(maps.Keys(sourceIndex)) {
		item := sourceIndex[path]
		if item.mode == "160000" || item != copyIndex[path] {
			continue
		}
		a, ae := trackedHash(ctx, root, path, item)
		b, be := trackedHash(ctx, restored, path, item)
		if ae != nil || be != nil || a != b {
			report.report(ContentMismatch, joined(repo.Path, path), "actual working tree content or executable mode differs")
		}
	}
	report.CheckedRepos++
}

func joined(repo, path string) string {
	return filepath.ToSlash(filepath.Join(filepath.FromSlash(repo), filepath.FromSlash(path)))
}

func readRefs(ctx context.Context, run Exec, path string) (map[string]string, error) {
	lines, err := run.git(ctx, path, "for-each-ref", "--format=%(refname)%09%(objectname)", "refs/")
	if err != nil {
		return nil, err
	}
	result := make(map[string]string)
	for line := range strings.SplitSeq(lines, "\n") {
		if line == "" {
			continue
		}
		name, hash, ok := strings.Cut(line, "\t")
		if !ok || !strings.HasPrefix(name, "refs/") || !objectSyntax.MatchString(hash) {
			return nil, ErrGit
		}
		result[name] = hash
	}
	return result, nil
}

type indexEntry struct {
	mode string
	hash string
}

func treeIndex(ctx context.Context, run Exec, path string) (map[string]indexEntry, []string, error) {
	stages, err := run.git(ctx, path, "ls-files", "--stage", "-z", "--")
	if err != nil {
		return nil, nil, err
	}
	index := make(map[string]indexEntry)
	for record := range strings.SplitSeq(stages, "\x00") {
		if record == "" {
			continue
		}
		header, name, _ := strings.Cut(record, "\t")
		fields := strings.Fields(header)
		if len(fields) != 3 || !filepath.IsLocal(filepath.FromSlash(name)) || fields[2] != "0" || !objectSyntax.MatchString(fields[1]) {
			return nil, nil, ErrGit
		}
		index[name] = indexEntry{mode: fields[0], hash: fields[1]}
	}
	flags, err := run.git(ctx, path, "ls-files", "-v", "-z", "--")
	if err != nil {
		return nil, nil, err
	}
	var hidden []string
	for flag := range strings.SplitSeq(flags, "\x00") {
		if len(flag) > 2 && flag[1] == ' ' && (flag[0] == 'S' || flag[0] >= 'a' && flag[0] <= 'z') {
			hidden = append(hidden, flag[2:])
		}
	}
	return index, hidden, nil
}

func trackedHash(ctx context.Context, root *os.Root, path string, item indexEntry) (string, error) {
	if ctx.Err() != nil {
		return "", ctx.Err()
	}
	path = filepath.FromSlash(path)
	info, err := root.Lstat(path)
	if err != nil {
		return "", err
	}
	var digest hash.Hash
	if len(item.hash) == 64 {
		digest = sha256.New()
	} else {
		digest = sha1.New()
	}
	switch item.mode {
	case "120000":
		if info.Mode()&os.ModeSymlink == 0 {
			return "", ErrInput
		}
		value, err := root.Readlink(path)
		if err != nil {
			return "", err
		}
		_, _ = fmt.Fprintf(digest, "blob %d\x00%s", len(value), value)
	case "100644", "100755":
		if !info.Mode().IsRegular() || (info.Mode()&0100 != 0) != (item.mode == "100755") {
			return "", ErrInput
		}
		file, err := root.Open(path)
		if err != nil {
			return "", err
		}
		defer file.Close()
		opened, err := file.Stat()
		if err != nil || !opened.Mode().IsRegular() || !os.SameFile(opened, info) {
			return "", ErrInput
		}
		_, _ = fmt.Fprintf(digest, "blob %d\x00", info.Size())
		if total, err := io.Copy(digest, file); err != nil || total != info.Size() {
			return "", ErrInput
		}
	default:
		return "", ErrInput
	}
	return hex.EncodeToString(digest.Sum(nil)), ctx.Err()
}
