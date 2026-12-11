package docker

import (
	"archive/tar"
	"context"
	"errors"
	"io"
	"path"
	"strings"
	"time"

	"github.com/molecule-dev/molecule/go/core/codesandbox"
)

var _ codesandbox.ArchiveExporter = (*sandbox)(nil)
var _ codesandbox.PassiveArchiveReader = (*passiveSandbox)(nil)

type workspaceArchive struct {
	*io.PipeReader
	cancel context.CancelFunc
}

func (a *workspaceArchive) Close() error {
	a.cancel()
	return a.PipeReader.Close()
}

func (s *sandbox) ExportFiles(ctx context.Context, file string, options codesandbox.ArchiveOptions) (io.ReadCloser, error) {
	return s.exportWorkspace(ctx, file, options, false)
}

func (r *passiveSandbox) ExportFiles(ctx context.Context, file string, options codesandbox.ArchiveOptions) (io.ReadCloser, error) {
	return r.sandbox.exportWorkspace(ctx, file, options, true)
}

func (s *sandbox) exportWorkspace(ctx context.Context, file string, options codesandbox.ArchiveOptions, running bool) (io.ReadCloser, error) {
	target, err := workspacePath(file, true)
	if err != nil {
		return nil, err
	}
	options, valid := workspaceArchiveOptions(options)
	if !valid {
		return nil, codesandbox.ErrInput
	}
	state, err := s.usable(ctx, running)
	if err != nil {
		return nil, err
	}
	if !namedWorkspace(state) {
		return nil, codesandbox.ErrUnsupported
	}
	bounded, cancel := context.WithTimeout(ctx, options.Timeout)
	archive, err := s.openWorkspace(bounded, options.Timeout)
	if err != nil {
		cancel()
		return nil, err
	}
	reader, writer := io.Pipe()
	stop := context.AfterFunc(bounded, func() { _ = writer.CloseWithError(bounded.Err()) })
	go func() {
		defer cancel()
		defer stop()
		defer archive.Close()
		_ = writer.CloseWithError(copyWorkspaceArchive(writer, archive, strings.TrimPrefix(target, "/"), options.MaxBytes))
	}()
	return &workspaceArchive{PipeReader: reader, cancel: cancel}, nil
}

func workspaceArchiveOptions(options codesandbox.ArchiveOptions) (codesandbox.ArchiveOptions, bool) {
	if options.MaxBytes == 0 {
		options.MaxBytes = maxReply
	}
	if options.Timeout == 0 {
		options.Timeout = 30 * time.Second
	}
	return options, options.MaxBytes > 0 && options.MaxBytes <= maxPassiveScanBytes &&
		options.Timeout > 0 && options.Timeout <= 5*time.Minute
}

type boundedArchiveWriter struct {
	io.Writer
	remaining int64
}

func (w *boundedArchiveWriter) Write(data []byte) (int, error) {
	if int64(len(data)) > w.remaining {
		return 0, codesandbox.ErrOutput
	}
	n, err := w.Writer.Write(data)
	w.remaining -= int64(n)
	return n, err
}

func copyWorkspaceArchive(destination io.Writer, source io.Reader, target string, maximum int64) error {
	limited := &io.LimitedReader{R: source, N: maxPassiveScanBytes}
	reader := tar.NewReader(limited)
	writer := tar.NewWriter(&boundedArchiveWriter{Writer: destination, remaining: maximum})
	root := path.Base(target)
	found := false
	for {
		header, err := reader.Next()
		if errors.Is(err, io.EOF) && limited.N > 0 {
			break
		}
		if err != nil {
			return codesandbox.ErrOutput
		}
		name, err := workspaceArchiveName(header.Name)
		if err != nil {
			return err
		}
		if name != target && !strings.HasPrefix(name, target+"/") {
			continue
		}
		mapped := root + strings.TrimPrefix(name, target)
		if err := prepareWorkspaceHeader(header, mapped, target, root); err != nil {
			return err
		}
		if err := writer.WriteHeader(header); err != nil {
			return err
		}
		if _, err := io.Copy(writer, reader); err != nil {
			return err
		}
		found = true
	}
	if !found {
		return codesandbox.ErrFileNotFound
	}
	return writer.Close()
}

func prepareWorkspaceHeader(header *tar.Header, mapped, target, root string) error {
	switch header.Typeflag {
	case tar.TypeReg, tar.TypeRegA, tar.TypeDir:
	case tar.TypeSymlink:
		resolved := path.Join(path.Dir(mapped), header.Linkname)
		if strings.ContainsAny(header.Linkname, "\x00\r\n\\") || path.IsAbs(header.Linkname) ||
			(resolved != root && !strings.HasPrefix(resolved, root+"/")) {
			return codesandbox.ErrOutput
		}
	case tar.TypeLink:
		link, err := workspaceArchiveName(header.Linkname)
		if err != nil || !strings.HasPrefix(link, target+"/") {
			return codesandbox.ErrOutput
		}
		header.Linkname = root + strings.TrimPrefix(link, target)
	default:
		return codesandbox.ErrOutput
	}
	header.Name = mapped
	header.Mode &= 0777
	header.Uid, header.Gid = 0, 0
	header.Uname, header.Gname = "", ""
	header.PAXRecords, header.Xattrs = nil, nil
	return nil
}
