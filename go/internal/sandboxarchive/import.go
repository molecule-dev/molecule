// Package sandboxarchive handles bounded workspace archives shared by sandbox providers.
package sandboxarchive

import (
	"archive/tar"
	"context"
	"errors"
	"io"
	"path"
	"slices"
	"strings"

	"github.com/molecule-dev/molecule/go/core/codesandbox"
)

const maxArchiveEntries = 32768

type archiveEntry struct {
	kind     byte
	explicit bool
}

// Sanitize validates a workspace tar and removes source ownership and privileged metadata.
func Sanitize(ctx context.Context, dst io.Writer, src io.Reader, limit int64) error {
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
