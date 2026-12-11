package e2b

import (
	"context"
	"errors"
	"io"
	"net/http"
	"net/url"
	"path"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/molecule-dev/molecule/go/core/codesandbox"
	"github.com/molecule-dev/molecule/go/core/httpclient"
	"github.com/molecule-dev/molecule/go/internal/uuid"
)

var _ codesandbox.ArchiveExporter = (*handle)(nil)

const maxArchiveBytes = 1 << 30
const archivePrefix = "/tmp/go-molecule-archive-"

func (h *handle) ExportFiles(ctx context.Context, name string, options codesandbox.ArchiveOptions) (io.ReadCloser, error) {
	name = strings.TrimRight(name, "/")
	options, valid := archiveLimits(options)
	if !validPath(name) || !valid {
		return nil, codesandbox.ErrInput
	}
	ctx, cancel := context.WithTimeout(ctx, options.Timeout)
	archive := archivePrefix + uuid.New() + ".tar"
	cleanup := func() error {
		cancel()
		return h.removeArchiveScratch(ctx, archive)
	}
	limit := strconv.FormatInt((options.MaxBytes+1023)/1024, 10)
	command := "umask 077 && ulimit -f " + limit + " && tar -cf " + shellQuote(archive) +
		" -C " + shellQuote(path.Dir(name)) + " -- " + shellQuote(path.Base(name)) + " && wc -c < " + shellQuote(archive)
	result, err := h.Exec(ctx, command, codesandbox.ExecOptions{Timeout: options.Timeout})
	if err != nil {
		return nil, errors.Join(err, cleanup())
	}
	length, err := strconv.ParseInt(strings.TrimSpace(result.Stdout), 10, 64)
	if result.ExitCode != 0 || err != nil || length <= 0 || length > options.MaxBytes {
		return nil, errors.Join(codesandbox.ErrOutput, cleanup())
	}
	transport, headers, err := h.connectGuest(ctx, options.Timeout, "")
	if err != nil {
		return nil, errors.Join(err, cleanup())
	}
	reply, err := transport.Open(ctx, httpclient.Request{Method: http.MethodGet, URL: "/files", Query: url.Values{"path": {archive}}, Header: headers})
	if err != nil {
		return nil, errors.Join(pathFailure(err), cleanup())
	}
	stream := &archiveStream{body: reply.Body, ctx: ctx, remaining: length, cleanup: cleanup}
	context.AfterFunc(ctx, func() { _ = stream.Close() })
	return stream, nil
}

func archiveLimits(options codesandbox.ArchiveOptions) (codesandbox.ArchiveOptions, bool) {
	if options.MaxBytes == 0 {
		options.MaxBytes = 256 << 20
	}
	if options.Timeout == 0 {
		options.Timeout = 5 * time.Minute
	}
	return options, options.MaxBytes > 0 && options.MaxBytes <= maxArchiveBytes && options.Timeout >= time.Millisecond && options.Timeout <= 30*time.Minute
}

func (h *handle) removeArchiveScratch(ctx context.Context, names ...string) error {
	ctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 10*time.Second)
	defer cancel()
	var cleanupErr error
	for _, name := range names {
		if err := h.DeleteFile(ctx, name); err != nil && !errors.Is(err, codesandbox.ErrFileNotFound) {
			cleanupErr = errors.Join(cleanupErr, err)
		}
	}
	return cleanupErr
}

func shellQuote(value string) string {
	return "'" + strings.ReplaceAll(value, "'", "'\"'\"'") + "'"
}

type archiveStream struct {
	body      io.ReadCloser
	ctx       context.Context
	remaining int64
	cleanup   func() error
	once      sync.Once
	closeErr  error
	readErr   error
}

func (stream *archiveStream) Read(destination []byte) (int, error) {
	if len(destination) == 0 {
		return 0, nil
	}
	if stream.readErr != nil {
		return 0, stream.readErr
	}
	if stream.remaining == 0 {
		var extra [1]byte
		n, err := stream.body.Read(extra[:])
		if n != 0 {
			err = codesandbox.ErrOutput
		}
		if err == nil {
			return 0, nil
		}
		return 0, stream.finishRead(err)
	}
	n, err := stream.body.Read(destination[:min(int64(len(destination)), stream.remaining)])
	stream.remaining -= int64(n)
	if err == nil {
		return n, nil
	}
	if errors.Is(err, io.EOF) && stream.remaining != 0 {
		err = codesandbox.ErrOutput
	}
	return n, stream.finishRead(err)
}

func (stream *archiveStream) finishRead(err error) error {
	if cause := stream.ctx.Err(); cause != nil {
		err = cause
	}
	if cleanupErr := stream.Close(); cleanupErr != nil {
		err = errors.Join(err, cleanupErr)
	}
	stream.readErr = err
	return err
}

func (stream *archiveStream) Close() error {
	stream.once.Do(func() { stream.closeErr = errors.Join(stream.body.Close(), stream.cleanup()) })
	return stream.closeErr
}
