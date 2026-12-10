package docker

import (
	"archive/tar"
	"bytes"
	"context"
	"encoding/base64"
	"errors"
	"io"
	"net/url"
	"path"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/molecule-dev/molecule/go/core/codesandbox"
	"github.com/molecule-dev/molecule/go/core/httpclient"
	"github.com/molecule-dev/molecule/go/internal/uuid"
)

const maxFileBytes = 16 << 20

const readWorkspaceFile = `resolved=$(readlink -f -- "$1") || exit 3
case "$resolved" in /workspace/*) ;; *) exit 3;; esac
test -f "$resolved" || exit 3
head -c "$2" -- "$resolved"`

func (s *sandbox) ReadFile(ctx context.Context, file string) ([]byte, error) {
	file, err := workspacePath(file, false)
	if err != nil {
		return nil, err
	}
	state, err := s.usable(ctx, false)
	if err != nil {
		return nil, err
	}
	if state.State.Running && !state.State.Paused {
		result, err := s.exec(ctx, []string{"/bin/sh", "-c", readWorkspaceFile, "go-read", file, strconv.Itoa(maxFileBytes + 1)}, codesandbox.ExecOptions{})
		if err != nil {
			return nil, err
		}
		if result.ExitCode == 3 {
			return nil, codesandbox.ErrFileNotFound
		}
		if result.ExitCode != 0 || len(result.Stdout) > maxFileBytes {
			return nil, codesandbox.ErrOutput
		}
		return []byte(result.Stdout), nil
	}
	return s.readArchiveFile(ctx, file)
}

func (s *sandbox) readArchiveFile(ctx context.Context, file string) ([]byte, error) {
	request := httpclient.Request{URL: "/containers/" + s.id + "/archive", Query: url.Values{"path": {file}}}
	response, err := s.provider.api(ctx, request, nil)
	if errors.Is(err, codesandbox.ErrNotFound) {
		return nil, codesandbox.ErrFileNotFound
	}
	if err != nil {
		return nil, err
	}
	reader := tar.NewReader(bytes.NewReader(response.Body))
	item, err := reader.Next()
	if err != nil || (item.Typeflag != tar.TypeReg && item.Typeflag != tar.TypeRegA) || item.Name != path.Base(file) || item.Size > maxFileBytes {
		return nil, codesandbox.ErrOutput
	}
	data, err := io.ReadAll(reader)
	if err != nil || int64(len(data)) != item.Size {
		return nil, codesandbox.ErrOutput
	}
	if _, err := reader.Next(); err != io.EOF {
		return nil, codesandbox.ErrOutput
	}
	return data, nil
}

const prepareWorkspaceFile = `mkdir -p -- "$1" || exit 1
directory=$(readlink -f -- "$1") || exit 1
case "$directory" in /workspace|/workspace/*) ;; *) exit 1;; esac
umask 077
set -C
test ! -L "$directory/$2" && : > "$directory/$2" || exit 1
printf '%s' "$directory/$2"`

const appendWorkspaceFile = `test ! -L "$1" && test -f "$1" || exit 1
printf '%s' "$2" | base64 -d >> "$1"`

func (s *sandbox) WriteFile(ctx context.Context, file string, content []byte) error {
	file, err := workspacePath(file, false)
	if err != nil {
		return err
	}
	if len(content) > maxFileBytes {
		return codesandbox.ErrInput
	}
	tempName := ".molecule-" + uuid.New()
	result, err := s.exec(ctx, []string{"/bin/sh", "-c", prepareWorkspaceFile, "go-prepare", path.Dir(file), tempName}, codesandbox.ExecOptions{})
	if err != nil {
		return err
	}
	temp, invalid := workspacePath(result.Stdout, false)
	if result.ExitCode != 0 || invalid != nil || path.Base(temp) != tempName {
		return codesandbox.ErrUpstream
	}
	written := false
	defer func() {
		if written {
			return
		}
		cleanup, cancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
		defer cancel()
		_ = s.DeleteFile(cleanup, temp)
	}()
	// Keep each encoded argument below Linux's per-argument size limit.
	for chunk := range slices.Chunk(content, 72<<10) {
		result, err := s.exec(ctx, []string{"/bin/sh", "-c", appendWorkspaceFile, "go-append", temp, base64.StdEncoding.EncodeToString(chunk)}, codesandbox.ExecOptions{})
		if err != nil {
			return err
		}
		if result.ExitCode != 0 {
			return codesandbox.ErrUpstream
		}
	}
	target := path.Join(path.Dir(temp), path.Base(file))
	result, err = s.exec(ctx, []string{"/bin/mv", "-fT", "--", temp, target}, codesandbox.ExecOptions{})
	if err != nil {
		return err
	}
	if result.ExitCode != 0 {
		return codesandbox.ErrUpstream
	}
	written = true
	return nil
}

const directoryScript = `directory=$(readlink -f -- "$1") || exit 3
case "$directory" in /workspace|/workspace/*) ;; *) exit 3;; esac
test -d "$directory" || exit 3
for entry in "$directory"/* "$directory"/.[!.]* "$directory"/..?*; do
  if [ ! -e "$entry" ] && [ ! -L "$entry" ]; then continue; fi
  if [ -L "$entry" ]; then kind=l; elif [ -d "$entry" ]; then kind=d; else kind=f; fi
  size=$(stat -c '%s' -- "$entry") || exit 1
  printf '%s\0%s\0%s\0' "${entry##*/}" "$kind" "$size"
  if [ "$kind" = l ]; then readlink -n -- "$entry" || exit 1; fi
  printf '\0'
done`

func (s *sandbox) ReadDir(ctx context.Context, directory string) ([]codesandbox.DirEntry, error) {
	directory, err := workspacePath(directory, true)
	if err != nil {
		return nil, err
	}
	result, err := s.exec(ctx, []string{"/bin/sh", "-c", directoryScript, "go-list", directory}, codesandbox.ExecOptions{})
	if err != nil {
		return nil, err
	}
	if result.ExitCode == 3 {
		return nil, codesandbox.ErrFileNotFound
	}
	if result.ExitCode != 0 || len(result.Stdout) > 1<<20 {
		return nil, codesandbox.ErrOutput
	}
	fields := strings.Split(result.Stdout, "\x00")
	if len(fields)%4 != 1 || fields[len(fields)-1] != "" || len(fields) > 4*4096+1 {
		return nil, codesandbox.ErrOutput
	}
	entries := make([]codesandbox.DirEntry, 0, (len(fields)-1)/4)
	for offset := 0; offset < len(fields)-1; offset += 4 {
		name, kind := fields[offset], fields[offset+1]
		size, err := strconv.ParseInt(fields[offset+2], 10, 64)
		if err != nil || size < 0 || name == "" || kind != "d" && kind != "f" && kind != "l" {
			return nil, codesandbox.ErrOutput
		}
		item := codesandbox.DirEntry{Name: name, Directory: kind == "d", Size: size}
		if kind == "l" {
			item.SymlinkTarget = &fields[offset+3]
		}
		entries = append(entries, item)
	}
	slices.SortFunc(entries, func(a, b codesandbox.DirEntry) int { return strings.Compare(a.Name, b.Name) })
	return entries, nil
}

const deleteWorkspaceFile = `directory=$(readlink -f -- "$1") || exit 0
case "$directory" in /workspace|/workspace/*) ;; *) exit 1;; esac
rm -f -- "$directory/$2"`

func (s *sandbox) DeleteFile(ctx context.Context, file string) error {
	file, err := workspacePath(file, false)
	if err != nil {
		return err
	}
	result, err := s.exec(ctx, []string{"/bin/sh", "-c", deleteWorkspaceFile, "go-delete", path.Dir(file), path.Base(file)}, codesandbox.ExecOptions{})
	if err != nil {
		return err
	}
	if result.ExitCode != 0 {
		return codesandbox.ErrUpstream
	}
	return nil
}
