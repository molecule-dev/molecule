package e2b

import (
	"archive/tar"
	"context"
	"errors"
	"fmt"
	"io"
	"path"
	"slices"
	"strings"
	"time"

	"github.com/molecule-dev/molecule/go/core/codesandbox"
	"github.com/molecule-dev/molecule/go/internal/uuid"
)

var _ codesandbox.ArchiveImporter = (*handle)(nil)

const archiveChunkBytes = 4 << 20
const maxArchiveEntries = 32768

func (h *handle) ImportFiles(ctx context.Context, destination string, src io.Reader, options codesandbox.ArchiveOptions) (err error) {
	destination = strings.TrimRight(destination, "/")
	options, valid := archiveLimits(options)
	if !validPath(destination) || src == nil || !valid {
		return codesandbox.ErrInput
	}
	ctx, cancel := context.WithTimeout(ctx, options.Timeout)
	defer cancel()
	archive := archivePrefix + uuid.New() + ".tar"
	upload := archiveUpload{ctx: ctx, sandbox: h, archive: archive, piece: archive + ".part", limit: options.MaxBytes}
	defer func() {
		if upload.touched {
			if cleanupErr := h.removeArchiveScratch(ctx, upload.piece, archive); cleanupErr != nil {
				err = errors.Join(err, fmt.Errorf("code sandbox: remove archive scratch: %w", cleanupErr))
			}
		}
	}()
	if err := sanitizeArchive(ctx, &upload, src, options.MaxBytes); err != nil {
		return fmt.Errorf("code sandbox: prepare archive import: %w", err)
	}
	if err := upload.flush(); err != nil {
		return err
	}
	quoted := shellQuote(destination)
	command := "mkdir -p -- " + quoted + " && test \"$(realpath -- " + quoted + ")\" = " + quoted +
		" && tar --extract --no-same-owner --no-same-permissions --no-overwrite-dir --file " + shellQuote(archive) + " --directory " + quoted
	if err := h.runArchiveCommand(ctx, command); err != nil {
		return fmt.Errorf("code sandbox: extract archive: %w", err)
	}
	return nil
}

func (h *handle) runArchiveCommand(ctx context.Context, command string) error {
	deadline, _ := ctx.Deadline()
	if err := ctx.Err(); err != nil {
		return err
	}
	remaining := time.Until(deadline)
	if remaining < time.Millisecond {
		return context.DeadlineExceeded
	}
	result, err := h.Exec(ctx, command, codesandbox.ExecOptions{Timeout: remaining})
	if err != nil {
		return err
	}
	if result.ExitCode != 0 {
		return fmt.Errorf("%w (guest command exit %d)", codesandbox.ErrOutput, result.ExitCode)
	}
	return nil
}

type archiveUpload struct {
	ctx     context.Context
	sandbox *handle
	archive string
	piece   string
	limit   int64
	length  int64
	pending []byte
	touched bool
	started bool
}

func (u *archiveUpload) Write(data []byte) (int, error) {
	if int64(len(data)) > u.limit-u.length {
		return 0, codesandbox.ErrOutput
	}
	written := 0
	for len(data) != 0 {
		count := min(archiveChunkBytes-len(u.pending), len(data))
		u.pending = append(u.pending, data[:count]...)
		data = data[count:]
		written += count
		u.length += int64(count)
		if len(u.pending) == archiveChunkBytes {
			if err := u.flush(); err != nil {
				return written, err
			}
		}
	}
	return written, nil
}

func (u *archiveUpload) flush() error {
	if len(u.pending) == 0 {
		return nil
	}
	u.touched = true
	if err := u.sandbox.WriteFile(u.ctx, u.piece, u.pending); err != nil {
		if u.started {
			return fmt.Errorf("code sandbox: upload subsequent archive piece: %w", err)
		}
		return fmt.Errorf("code sandbox: upload first archive piece: %w", err)
	}
	redirect := ">"
	if u.started {
		redirect = ">>"
	}
	command := "umask 077 && cat -- " + shellQuote(u.piece) + " " + redirect + " " + shellQuote(u.archive) + " && rm -f -- " + shellQuote(u.piece)
	if err := u.sandbox.runArchiveCommand(u.ctx, command); err != nil {
		return fmt.Errorf("code sandbox: spool archive piece: %w", err)
	}
	u.started = true
	u.pending = u.pending[:0]
	return nil
}

type archiveEntry struct {
	kind     byte
	explicit bool
}

func sanitizeArchive(ctx context.Context, dst io.Writer, src io.Reader, limit int64) error {
	limited := &io.LimitedReader{R: src, N: limit + 1}
	reader, writer := tar.NewReader(limited), tar.NewWriter(dst)
	entries := map[string]archiveEntry{".": {kind: tar.TypeDir, explicit: true}}
	for {
		if err := ctx.Err(); err != nil {
			return err
		}
		header, err := reader.Next()
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			return codesandbox.ErrInput
		}
		name, ok := archiveMemberName(header.Name)
		if !ok || len(entries) >= maxArchiveEntries || header.Size < 0 || header.Size > limit {
			return codesandbox.ErrInput
		}
		if name == "." && header.Typeflag == tar.TypeDir && header.Size == 0 {
			continue
		}
		kind, target, ok := archiveMember(header, entries)
		if !ok || !registerArchiveMember(entries, name, kind) {
			return codesandbox.ErrInput
		}
		if err := writer.WriteHeader(&tar.Header{Name: name, Typeflag: kind, Linkname: target, Mode: header.Mode & 0777,
			Size: header.Size, ModTime: header.ModTime, Format: tar.FormatPAX}); err != nil {
			return err
		}
		if _, err := io.CopyN(writer, reader, header.Size); err != nil {
			return err
		}
	}
	if _, err := io.Copy(io.Discard, limited); err != nil {
		return err
	}
	if limited.N == 0 || limit+1-limited.N < 1024 {
		return codesandbox.ErrInput
	}
	return writer.Close()
}

func archiveMemberName(name string) (string, bool) {
	if name == "" || len(name) > 4096 || path.IsAbs(name) || strings.ContainsAny(name, "\x00\\") {
		return "", false
	}
	parts := strings.Split(name, "/")
	return path.Clean(name), len(parts) <= 64 && !slices.Contains(parts, "..")
}

func archiveMember(header *tar.Header, entries map[string]archiveEntry) (byte, string, bool) {
	switch header.Typeflag {
	case tar.TypeReg, tar.TypeRegA:
		return tar.TypeReg, "", true
	case tar.TypeDir:
		return tar.TypeDir, "", header.Size == 0
	case tar.TypeSymlink:
		name, ok := archiveMemberName(header.Linkname)
		return tar.TypeSymlink, name, ok && header.Size == 0
	case tar.TypeLink:
		name, ok := archiveMemberName(header.Linkname)
		return tar.TypeLink, name, ok && header.Size == 0 && entries[name].kind == tar.TypeReg
	default:
		return 0, "", false
	}
}

func registerArchiveMember(entries map[string]archiveEntry, name string, kind byte) bool {
	if previous, exists := entries[name]; exists && (previous.explicit || kind != tar.TypeDir) {
		return false
	}
	for parent := path.Dir(name); parent != "."; parent = path.Dir(parent) {
		if previous, exists := entries[parent]; exists && previous.kind != tar.TypeDir {
			return false
		}
		if _, exists := entries[parent]; !exists {
			entries[parent] = archiveEntry{kind: tar.TypeDir}
		}
	}
	entries[name] = archiveEntry{kind: kind, explicit: true}
	return true
}
