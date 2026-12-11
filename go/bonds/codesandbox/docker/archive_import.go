package docker

import (
	"archive/tar"
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"strings"
	"time"

	"github.com/molecule-dev/molecule/go/core/codesandbox"
	"github.com/molecule-dev/molecule/go/core/httpclient"
	"github.com/molecule-dev/molecule/go/internal/sandboxarchive"
	"github.com/molecule-dev/molecule/go/internal/uuid"
)

var _ codesandbox.ArchiveImporter = (*sandbox)(nil)

const extractWorkspaceArchive = `cd /workspace || exit 1
expected=/workspace
for segment do
  test ! -L "$segment" && mkdir -p -- "$segment" && cd -- "$segment" || exit 1
  expected="$expected/$segment"
  test "$(pwd -P)" = "$expected" || exit 1
done
umask 077
tar -xf "$MOLECULE_ARCHIVE_FILE" --no-same-owner --no-same-permissions`

// ImportFiles restores an archive into a running sandbox's named workspace.
func (s *sandbox) ImportFiles(ctx context.Context, destination string, source io.Reader, options codesandbox.ArchiveOptions) (err error) {
	destination, err = workspacePath(destination, true)
	options, valid := workspaceArchiveOptions(options)
	if err != nil || !valid || options.Timeout < time.Second || source == nil {
		return codesandbox.ErrInput
	}
	bounded, cancel := context.WithTimeout(ctx, options.Timeout)
	defer cancel()
	state, err := s.usable(bounded, true)
	if err != nil {
		return err
	}
	if !namedWorkspace(state) {
		return codesandbox.ErrUnsupported
	}
	scratch, err := os.CreateTemp("", "go-molecule-docker-archive-*")
	if err != nil {
		return fmt.Errorf("code sandbox: open archive scratch: %w", err)
	}
	name := scratch.Name()
	defer func() { err = errors.Join(err, scratch.Close(), os.Remove(name)) }()
	output := &boundedArchiveWriter{Writer: scratch, remaining: options.MaxBytes}
	if err := sandboxarchive.Sanitize(bounded, output, source, options.MaxBytes); err != nil {
		return err
	}
	size, err := scratch.Seek(0, io.SeekCurrent)
	if err != nil {
		return err
	}
	if _, err := scratch.Seek(0, io.SeekStart); err != nil {
		return err
	}
	leaf := ".go-molecule-archive-" + uuid.New() + ".tar"
	var header bytes.Buffer
	writer := tar.NewWriter(&header)
	// Docker unpacks a single provider-generated regular member. The guest
	// unprivileged user extracts its payload, so the uploaded archive never
	// controls the daemon's extraction paths, ownership, or permissions.
	if err := writer.WriteHeader(&tar.Header{Name: leaf, Mode: 0600, Size: size, Uid: 65534, Gid: 65534}); err != nil {
		return err
	}
	deadline, _ := bounded.Deadline()
	remaining := time.Until(deadline)
	if remaining < time.Second {
		return context.DeadlineExceeded
	}
	guestFile := "/workspace/" + leaf
	defer func() {
		cleanup, cancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
		defer cancel()
		err = errors.Join(err, s.DeleteFile(cleanup, guestFile))
	}()
	padding := make([]byte, 1024+(512-size%512)%512)
	_, err = s.provider.api(bounded, httpclient.Request{
		Method: http.MethodPut, URL: "/containers/" + s.id + "/archive",
		Query:   url.Values{"path": {"/workspace"}, "noOverwriteDirNonDir": {"true"}, "copyUIDGID": {"true"}},
		Header:  http.Header{"Content-Type": {"application/x-tar"}},
		Body:    io.MultiReader(&header, scratch, bytes.NewReader(padding)),
		Timeout: remaining,
	}, nil)
	if err != nil {
		return err
	}
	argv := []string{"/bin/sh", "-c", extractWorkspaceArchive, "go-extract-archive"}
	if destination != "/workspace" {
		argv = append(argv, strings.Split(strings.TrimPrefix(destination, "/workspace/"), "/")...)
	}
	remaining = time.Until(deadline)
	if remaining < time.Second {
		return context.DeadlineExceeded
	}
	result, err := s.exec(bounded, argv, codesandbox.ExecOptions{
		Environment: map[string]string{"MOLECULE_ARCHIVE_FILE": guestFile}, Timeout: remaining,
	})
	if err != nil {
		return err
	}
	if result.ExitCode != 0 {
		return codesandbox.ErrOutput
	}
	return nil
}
