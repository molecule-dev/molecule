package docker

import (
	"archive/tar"
	"bytes"
	"context"
	"errors"
	"io"
	"net/http"
	"net/url"
	"path"
	"strings"
	"time"

	"github.com/molecule-dev/molecule/go/core/codesandbox"
	"github.com/molecule-dev/molecule/go/core/httpclient"
)

var _ codesandbox.ReadOnlyProvider = (*Provider)(nil)

const maxPassiveScanBytes = 128 << 20

type passiveSandbox struct{ sandbox *sandbox }

func (p *Provider) ReadOnly(ctx context.Context, id string) (codesandbox.FileReader, error) {
	s := &sandbox{provider: p, id: id}
	state, err := s.usable(ctx, true)
	if err != nil {
		if errors.Is(err, codesandbox.ErrNotFound) || errors.Is(err, codesandbox.ErrUnsupported) {
			return nil, nil
		}
		return nil, err
	}
	// The Engine's archive endpoint omits tmpfs contents. A named workspace
	// mount provides an observable file tree without running a guest process.
	if namedWorkspace(state) {
		return &passiveSandbox{sandbox: s}, nil
	}
	return nil, nil
}

func (r *passiveSandbox) ReadFile(ctx context.Context, file string) ([]byte, error) {
	file, err := workspacePath(file, false)
	if err != nil {
		return nil, err
	}
	if _, err := r.sandbox.usable(ctx, true); err != nil {
		return nil, err
	}
	return r.sandbox.readWorkspaceFile(ctx, file)
}

func (s *sandbox) readWorkspaceFile(ctx context.Context, file string) ([]byte, error) {
	archive, err := s.openWorkspace(ctx, 0)
	if err != nil {
		return nil, err
	}
	defer archive.Close()

	// Request the managed workspace root. Asking the daemon to traverse a
	// user-selected path can resolve a symlink before producing the archive.
	// Here only regular entries under the exact requested workspace path match.
	target := strings.TrimPrefix(file, "/")
	limited := &io.LimitedReader{R: archive, N: maxPassiveScanBytes}
	reader := tar.NewReader(limited)
	for {
		item, err := reader.Next()
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		if errors.Is(err, io.EOF) && limited.N > 0 {
			return nil, codesandbox.ErrFileNotFound
		}
		if err != nil {
			return nil, codesandbox.ErrOutput
		}
		name, err := workspaceArchiveName(item.Name)
		if err != nil {
			return nil, err
		}
		if name != target {
			continue
		}
		if item.Typeflag != tar.TypeReg && item.Typeflag != tar.TypeRegA {
			return nil, codesandbox.ErrFileNotFound
		}
		if item.Size > maxFileBytes {
			return nil, codesandbox.ErrOutput
		}
		data, err := io.ReadAll(reader)
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		if err != nil || int64(len(data)) != item.Size {
			return nil, codesandbox.ErrOutput
		}
		return data, nil
	}
}

func namedWorkspace(state inspection) bool {
	for _, mount := range state.Mounts {
		if mount.Type == "volume" && mount.Destination == "/workspace" {
			return true
		}
	}
	return false
}

func workspaceArchiveName(raw string) (string, error) {
	name := strings.TrimSuffix(strings.TrimPrefix(raw, "./"), "/")
	if strings.ContainsAny(name, "\x00\r\n\\") || path.Clean(name) != name ||
		(name != "workspace" && !strings.HasPrefix(name, "workspace/")) {
		return "", codesandbox.ErrOutput
	}
	return name, nil
}

func (s *sandbox) openWorkspace(ctx context.Context, timeout time.Duration) (io.ReadCloser, error) {
	request := httpclient.Request{Method: http.MethodGet, URL: "/containers/" + s.id + "/archive",
		Query: url.Values{"path": {"/workspace"}}, Timeout: timeout}
	provider := s.provider
	if client, ok := provider.client.(httpclient.StreamingClient); ok {
		reply, err := client.Open(ctx, request)
		if ctx.Err() != nil || err != nil || reply.Status != http.StatusOK || reply.Body == nil {
			if reply.Body != nil {
				_ = reply.Body.Close()
			}
			if ctx.Err() != nil {
				return nil, ctx.Err()
			}
			if reply.Status == http.StatusNotFound {
				return nil, codesandbox.ErrFileNotFound
			}
			return nil, codesandbox.ErrUpstream
		}
		return reply.Body, nil
	}
	reply, err := provider.api(ctx, request, nil)
	if errors.Is(err, codesandbox.ErrNotFound) {
		return nil, codesandbox.ErrFileNotFound
	}
	if err != nil {
		return nil, err
	}
	return io.NopCloser(bytes.NewReader(reply.Body)), nil
}
