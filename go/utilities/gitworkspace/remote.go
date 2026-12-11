package gitworkspace

import (
	"context"
	"net/url"
	"path/filepath"
	"strings"
)

// HeadOnRemote confirms that an admissible offsite remote currently advertises HEAD.
// Local remote locations must resolve outside workspaceRoot.
func HeadOnRemote(ctx context.Context, run Exec, repoPath, remote, workspaceRoot string) bool {
	if !filepath.IsAbs(repoPath) || !filepath.IsAbs(workspaceRoot) || remote == "" || strings.ContainsAny(remote, "\r\n\x00") {
		return false
	}
	head, _, err := resolveHead(ctx, run, repoPath)
	if err != nil || head == "" {
		return false
	}
	expanded, err := run.git(ctx, repoPath, "ls-remote", "--get-url", "--", remote)
	if err != nil {
		return false
	}
	address := strings.TrimSuffix(expanded, "\n")
	if address == "" || strings.ContainsAny(address, "\r\n\x00") {
		return false
	}
	var reply string
	switch {
	case strings.HasPrefix(address, "https://"):
		parsed, err := url.Parse(address)
		if err != nil || parsed.Hostname() == "" || parsed.User != nil || parsed.Fragment != "" || parsed.RawQuery != "" {
			return false
		}
		reply, err = run.git(ctx, repoPath, "-c", "protocol.allow=never", "-c", "protocol.https.allow=always",
			"-c", "http.sslVerify=true", "-c", "http.followRedirects=false", "ls-remote", "--heads", "--tags", "--", address)
		if err != nil {
			return false
		}
	case strings.HasPrefix(address, "file://"):
		parsed, err := url.Parse(address)
		if err != nil || parsed.Host != "" || parsed.User != nil || parsed.RawQuery != "" || parsed.Fragment != "" {
			return false
		}
		reply = localRemoteRefs(ctx, run, repoPath, workspaceRoot, parsed.Path)
	case !strings.ContainsRune(address, ':'):
		reply = localRemoteRefs(ctx, run, repoPath, workspaceRoot, address)
	default:
		return false
	}
	for line := range strings.SplitSeq(reply, "\n") {
		if hash, _, found := strings.Cut(line, "\t"); found && hash == head {
			return true
		}
	}
	return false
}

func localRemoteRefs(ctx context.Context, run Exec, directory, workspace, remote string) string {
	if !filepath.IsAbs(remote) {
		remote = filepath.Join(directory, remote)
	}
	root, err := filepath.EvalSymlinks(workspace)
	if err != nil {
		return ""
	}
	target, err := filepath.EvalSymlinks(remote)
	if err != nil || within(root, target) {
		return ""
	}
	if _, err := inspectLayout(ctx, run, target, target); err != nil {
		return ""
	}
	reply, err := run.git(ctx, target, "for-each-ref", "--format=%(objectname)%09%(refname)%0a%(*objectname)%09%(refname)", "refs/heads/", "refs/tags/")
	if err != nil {
		return ""
	}
	return reply
}
