// Package dumptool runs database snapshot tools with bounded, secret-free diagnostics.
package dumptool

import (
	"bytes"
	"context"
	"errors"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"time"
)

var (
	ErrDriver   = errors.New("database archive: snapshot tool failed")
	ErrData     = errors.New("database archive: snapshot data is absent or invalid")
	ErrTooLarge = errors.New("database archive: snapshot exceeds the size limit")
)

const DefaultMaxDumpBytes = 512 << 20
const DefaultTimeout = 5 * time.Minute

type Invocation struct {
	Program string
	Args    []string
	// Environment holds only connection-specific variables required by the tool.
	Environment []string
	Directory   string
	Stdin       io.Reader
	Stdout      io.Writer
}

type Runner func(context.Context, Invocation) error

func Run(ctx context.Context, invocation Invocation) error {
	executable, err := exec.LookPath(invocation.Program)
	if err != nil {
		return ErrDriver
	}
	command := exec.CommandContext(ctx, executable, invocation.Args...)
	command.Dir = invocation.Directory
	command.Env = append([]string{"PATH=" + os.Getenv("PATH"), "LANG=C", "LC_ALL=C", "HOME=/dev/null"}, invocation.Environment...)
	command.Stdin = invocation.Stdin
	command.Stdout = invocation.Stdout
	command.Stderr = io.Discard
	if err := command.Run(); err != nil {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		return ErrDriver
	}
	return nil
}

type Limit struct {
	MaxBytes int64
	Timeout  time.Duration
}

func (limit Limit) Resolve() (Limit, error) {
	if limit.MaxBytes == 0 {
		limit.MaxBytes = DefaultMaxDumpBytes
	}
	if limit.Timeout == 0 {
		limit.Timeout = DefaultTimeout
	}
	if limit.MaxBytes < 1 || limit.MaxBytes > 4<<30 || limit.Timeout < time.Second || limit.Timeout > time.Hour {
		return Limit{}, ErrData
	}
	return limit, nil
}

func Capture(ctx context.Context, run Runner, scope Limit, invocation Invocation) ([]byte, error) {
	ctx, cancel := context.WithTimeout(ctx, scope.Timeout)
	defer cancel()
	output := outputLimit{remaining: scope.MaxBytes}
	invocation.Stdout = &output
	if err := invoke(ctx, run, invocation); err != nil {
		if output.exceeded {
			return nil, ErrTooLarge
		}
		return nil, err
	}
	if output.exceeded {
		return nil, ErrTooLarge
	}
	if output.Len() == 0 {
		return nil, ErrData
	}
	return output.Bytes(), nil
}

func Restore(ctx context.Context, run Runner, scope Limit, invocation Invocation, path string) error {
	ctx, cancel := context.WithTimeout(ctx, scope.Timeout)
	defer cancel()
	file, err := OpenDump(path, scope.MaxBytes)
	if err != nil {
		return err
	}
	defer file.Close()
	invocation.Stdin = io.LimitReader(file, scope.MaxBytes)
	return invoke(ctx, run, invocation)
}

func Execute(ctx context.Context, run Runner, scope Limit, invocation Invocation) error {
	ctx, cancel := context.WithTimeout(ctx, scope.Timeout)
	defer cancel()
	return invoke(ctx, run, invocation)
}

// OpenDump accepts a regular, nonempty file produced by the archive extractor.
func OpenDump(path string, maxBytes int64) (*os.File, error) {
	if !filepath.IsAbs(path) {
		return nil, ErrData
	}
	before, err := os.Lstat(path)
	if err != nil || !before.Mode().IsRegular() || before.Size() == 0 {
		return nil, ErrData
	}
	if before.Size() > maxBytes {
		return nil, ErrTooLarge
	}
	file, err := os.Open(path)
	if err != nil {
		return nil, ErrData
	}
	opened, err := file.Stat()
	if err != nil || !opened.Mode().IsRegular() || !os.SameFile(before, opened) || before.Size() != opened.Size() {
		_ = file.Close()
		return nil, ErrData
	}
	return file, nil
}

func invoke(ctx context.Context, run Runner, invocation Invocation) error {
	if run == nil {
		run = Run
	}
	if err := run(ctx, invocation); err != nil {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		return ErrDriver
	}
	return ctx.Err()
}

type outputLimit struct {
	bytes.Buffer
	remaining int64
	exceeded  bool
}

func (limit *outputLimit) Write(data []byte) (int, error) {
	if int64(len(data)) > limit.remaining {
		limit.exceeded = true
		return 0, ErrTooLarge
	}
	n, err := limit.Buffer.Write(data)
	limit.remaining -= int64(n)
	return n, err
}

// EncodeSegment matches encodeURIComponent for artifact member names.
func EncodeSegment(text string) string {
	var result strings.Builder
	const digits = "0123456789ABCDEF"
	for i := range len(text) {
		c := text[i]
		if c >= 'a' && c <= 'z' || c >= 'A' && c <= 'Z' || c >= '0' && c <= '9' || strings.ContainsRune("-_.!~*'()", rune(c)) {
			result.WriteByte(c)
			continue
		}
		result.WriteByte('%')
		result.WriteByte(digits[c>>4])
		result.WriteByte(digits[c&15])
	}
	return result.String()
}
