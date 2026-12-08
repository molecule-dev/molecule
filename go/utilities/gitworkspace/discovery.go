package gitworkspace

import (
	"context"
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
)

type Remote struct {
	Name string
	// URL may contain credentials. Keep it inside the working session.
	URL string
}

type Repository struct {
	Path                    string
	HeadSHA                 string
	Branch                  string
	Remotes                 []Remote
	Bare                    bool
	Dirty                   bool
	HeadOnRemoteTrackingRef bool
	RemotesContainingHead   []string
}

type Unreadable struct {
	Path   string
	Reason string
}

type Discovery struct {
	Repos      []Repository
	Unreadable []Unreadable
}

type DiscoverOptions struct {
	SkipDirs []string
	MaxDepth int
}

var defaultSkipped = []string{"node_modules", ".pnpm-store", ".yarn", "bower_components", "__pycache__"}

func DiscoverRepos(ctx context.Context, run Exec, workspace string, options DiscoverOptions) (Discovery, error) {
	result := Discovery{Repos: []Repository{}, Unreadable: []Unreadable{}}
	if run == nil || !filepath.IsAbs(workspace) || options.MaxDepth < 0 || options.MaxDepth > 64 {
		return result, ErrInput
	}
	root, err := filepath.EvalSymlinks(workspace)
	if err != nil {
		return result, ErrInput
	}
	depth := options.MaxDepth
	if depth == 0 {
		depth = 6
	}
	skipItems := options.SkipDirs
	if skipItems == nil {
		skipItems = defaultSkipped
	}
	skip := make(map[string]bool)
	for _, name := range skipItems {
		if name == "." || name == ".." || name == "" || filepath.Base(name) != name {
			return result, ErrInput
		}
		skip[name] = true
	}
	relative := func(path string) string {
		reference, _ := filepath.Rel(root, path)
		return filepath.ToSlash(reference)
	}
	report := func(path, reason string) {
		result.Unreadable = append(result.Unreadable, Unreadable{Path: relative(path), Reason: reason})
	}
	var visit func(string, int) error
	visit = func(directory string, level int) error {
		if err := ctx.Err(); err != nil {
			return err
		}
		children, err := os.ReadDir(directory)
		if err != nil {
			report(directory, "unreadable-directory: unable to list directory")
			return nil
		}
		gitEntry, bare := candidate(children)
		if gitEntry || bare {
			repository, err := describe(ctx, run, root, directory, relative(directory), !gitEntry && bare)
			if err != nil {
				report(directory, "git-refused: repository layout or state could not be read")
			} else {
				result.Repos = append(result.Repos, repository)
				if repository.Bare {
					return nil
				}
			}
		}
		for _, child := range children {
			if child.Name() == ".git" {
				continue
			}
			path := filepath.Join(directory, child.Name())
			if child.Type()&fs.ModeSymlink != 0 {
				target, err := filepath.EvalSymlinks(path)
				if errors.Is(err, fs.ErrNotExist) {
					continue
				}
				if err != nil {
					report(path, "symlinked-directory: target could not be resolved")
					continue
				}
				stat, err := os.Stat(target)
				if err != nil || stat.IsDir() && !within(root, target) {
					report(path, "symlinked-directory: target is outside the searched workspace")
				}
				continue
			}
			if !child.IsDir() {
				continue
			}
			if skip[child.Name()] {
				probeSkipped(path, 2, report)
				continue
			}
			if level >= depth {
				report(path, "depth-limit: directory was not searched")
				continue
			}
			if err := visit(path, level+1); err != nil {
				return err
			}
		}
		return nil
	}
	err = visit(root, 0)
	return result, err
}

func candidate(children []os.DirEntry) (gitEntry bool, bare bool) {
	objects, head := false, false
	for _, child := range children {
		switch child.Name() {
		case ".git":
			gitEntry = true
		case "HEAD":
			head = !child.IsDir()
		case "objects":
			objects = child.IsDir() || child.Type()&fs.ModeSymlink != 0
		}
	}
	return gitEntry, objects && head
}

func probeSkipped(directory string, depth int, report func(string, string)) {
	entries, err := os.ReadDir(directory)
	if err != nil {
		report(directory, "skipped-directory: directory could not be searched for repositories")
		return
	}
	if regular, bare := candidate(entries); regular || bare {
		report(directory, "skipped-directory: repository found in excluded directory")
		return
	}
	if depth > 0 {
		for _, child := range entries {
			if child.IsDir() {
				probeSkipped(filepath.Join(directory, child.Name()), depth-1, report)
			}
		}
	}
}

func describe(ctx context.Context, run Exec, workspace, directory, relative string, bareCandidate bool) (Repository, error) {
	repo := Repository{Path: relative, Remotes: []Remote{}, RemotesContainingHead: []string{}}
	layout, err := inspectLayout(ctx, run, workspace, directory)
	if err != nil {
		return repo, err
	}
	if bareCandidate && !layout.bare {
		return repo, ErrGit
	}
	repo.Bare = layout.bare
	repo.HeadSHA, repo.Branch, err = resolveHead(ctx, run, directory)
	if err != nil {
		return repo, err
	}
	configured, err := run.git(ctx, directory, "remote", "-v")
	if err != nil {
		return repo, err
	}
	repo.Remotes = parseRemotes(configured)
	if !repo.Bare {
		status, err := statusPorcelain(ctx, run, directory, layout)
		if err != nil {
			return repo, err
		}
		repo.Dirty = status != ""
	}
	if repo.HeadSHA != "" {
		for _, remote := range repo.Remotes {
			cached, err := run.git(ctx, directory, "for-each-ref", "--count=1", "--contains", repo.HeadSHA, "--format=%(refname)", "refs/remotes/"+remote.Name+"/")
			if err != nil {
				return repo, err
			}
			if strings.TrimSpace(cached) != "" {
				repo.RemotesContainingHead = append(repo.RemotesContainingHead, remote.Name)
			}
		}
	}
	repo.HeadOnRemoteTrackingRef = len(repo.RemotesContainingHead) != 0
	return repo, nil
}

type repoLayout struct {
	gitDir   string
	bare     bool
	workTree string
}

func inspectLayout(ctx context.Context, run Exec, root, directory string) (repoLayout, error) {
	fields, err := run.git(ctx, directory, "rev-parse", "--path-format=absolute", "--absolute-git-dir", "--git-common-dir", "--is-bare-repository")
	if err != nil {
		return repoLayout{}, err
	}
	values := strings.Split(strings.TrimSuffix(fields, "\n"), "\n")
	if len(values) != 3 || values[2] != "true" && values[2] != "false" {
		return repoLayout{}, ErrGit
	}
	var layout repoLayout
	for i := range 2 {
		found, err := filepath.EvalSymlinks(values[i])
		if err != nil || !within(root, found) {
			return repoLayout{}, ErrGit
		}
		if i == 0 {
			layout.gitDir = found
		}
	}
	if values[2] == "true" && layout.gitDir == directory {
		layout.bare = true
		return layout, nil
	}
	marker, err := os.Lstat(filepath.Join(directory, ".git"))
	if err != nil || marker.Mode()&fs.ModeSymlink != 0 {
		return repoLayout{}, ErrGit
	}
	if values[2] == "true" {
		layout.workTree = directory
	} else {
		top, err := run.git(ctx, directory, "rev-parse", "--show-toplevel")
		if err != nil || filepath.Clean(strings.TrimSuffix(top, "\n")) != directory {
			return repoLayout{}, ErrGit
		}
	}
	return layout, nil
}

func statusPorcelain(ctx context.Context, run Exec, directory string, layout repoLayout) (string, error) {
	args, err := workingTreeArgs(ctx, run, directory, layout)
	if err != nil {
		return "", err
	}
	return run.git(ctx, directory, append(args, "status", "--porcelain=v1", "-z", "--untracked-files=all", "--ignore-submodules=none")...)
}

func workingTreeArgs(ctx context.Context, run Exec, directory string, layout repoLayout) ([]string, error) {
	args, err := filterOverrides(ctx, run, directory)
	if err != nil {
		return nil, err
	}
	if layout.workTree != "" {
		args = append(args, "--work-tree="+layout.workTree)
	}
	return args, nil
}

func parseRemotes(input string) []Remote {
	result := make([]Remote, 0)
	seen := make(map[string]bool)
	for line := range strings.SplitSeq(input, "\n") {
		name, address, ok := strings.Cut(line, "\t")
		if !ok || name == "" || seen[name] {
			continue
		}
		address = strings.TrimSuffix(strings.TrimSuffix(address, " (fetch)"), " (push)")
		if address == "" {
			continue
		}
		result = append(result, Remote{Name: name, URL: address})
		seen[name] = true
	}
	return result
}
