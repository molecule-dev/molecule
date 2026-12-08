// Package filesystem stores uploads inside an application-owned directory.
package filesystem

import (
	"context"
	"errors"
	"io"
	"io/fs"
	"os"
	"path/filepath"

	"github.com/molecule-dev/molecule/go/bonds/uploads/internal/stream"
	"github.com/molecule-dev/molecule/go/core/uploads"
	"github.com/molecule-dev/molecule/go/internal/uuid"
	"github.com/molecule-dev/molecule/go/utilities/validation"
)

// Provider owns a rooted upload directory.
type Provider struct {
	root     *os.Root
	maxBytes int64
}

var _ uploads.Provider = (*Provider)(nil)

const DefaultDirectory = "uploads"

// OpenFromEnvironment reads FILE_UPLOAD_PATH once while wiring the provider.
func OpenFromEnvironment(ctx context.Context, maxBytes int64) (*Provider, error) {
	directory := os.Getenv("FILE_UPLOAD_PATH")
	if directory == "" {
		directory = DefaultDirectory
	}
	return Open(ctx, directory, maxBytes)
}

// Open creates a dedicated upload directory and verifies that it is writable.
func Open(ctx context.Context, directory string, maxBytes int64) (*Provider, error) {
	if directory == "" || maxBytes < 0 || maxBytes >= 1<<50 {
		return nil, errors.New("uploads filesystem: invalid directory or size limit")
	}
	if maxBytes == 0 {
		maxBytes = stream.DefaultMaxBytes
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	directory = filepath.Clean(directory)
	if err := os.MkdirAll(filepath.Dir(directory), 0700); err != nil {
		return nil, err
	}
	created := false
	switch err := os.Mkdir(directory, 0700); {
	case err == nil:
		created = true
	case !errors.Is(err, fs.ErrExist):
		return nil, err
	}
	root, err := os.OpenRoot(directory)
	if err != nil {
		return nil, err
	}
	if created {
		if err = ignoreNewDirectory(root); err != nil {
			return nil, errors.Join(err, root.Close())
		}
	}
	p := &Provider{root: root, maxBytes: maxBytes}
	if err = p.Ping(ctx); err != nil {
		return nil, errors.Join(err, root.Close())
	}
	return p, nil
}

func ignoreNewDirectory(root *os.Root) error {
	file, err := root.OpenFile(".gitignore", os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
	if errors.Is(err, fs.ErrExist) {
		return nil
	}
	if err != nil {
		return err
	}
	_, err = file.WriteString("*\n")
	return errors.Join(err, file.Close())
}

func (p *Provider) Upload(ctx context.Context, input uploads.Input) (file uploads.File, err error) {
	id := uuid.New()
	staged := ".upload-" + id
	destination, err := p.root.OpenFile(staged, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
	if err != nil {
		return file, err
	}
	defer func() {
		if cleanupErr := p.root.Remove(staged); cleanupErr != nil && !errors.Is(cleanupErr, fs.ErrNotExist) {
			err = errors.Join(err, cleanupErr)
		}
	}()
	size, err := stream.Copy(ctx, destination, input, p.maxBytes)
	err = errors.Join(err, destination.Close())
	if err != nil {
		return file, err
	}
	if err = ctx.Err(); err != nil {
		return file, errors.Join(uploads.ErrAborted, err)
	}
	if err = p.root.Rename(staged, id); err != nil {
		return file, err
	}
	if err = ctx.Err(); err != nil {
		return file, errors.Join(uploads.ErrAborted, err, p.root.Remove(id))
	}
	return stream.File(id, input, size), nil
}

func (p *Provider) Get(ctx context.Context, id string) (io.ReadCloser, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if !validation.IsUUID(id) {
		return nil, uploads.ErrMissing
	}
	before, err := p.fileInfo(id)
	if err != nil {
		return nil, err
	}
	file, err := p.root.Open(id)
	if errors.Is(err, fs.ErrNotExist) {
		return nil, uploads.ErrMissing
	}
	if err != nil {
		return nil, err
	}
	info, err := file.Stat()
	if err != nil || !os.SameFile(before, info) {
		if err == nil {
			err = uploads.ErrMissing
		}
		return nil, errors.Join(err, file.Close())
	}
	return file, nil
}

func (p *Provider) Delete(ctx context.Context, id string) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	if !validation.IsUUID(id) {
		return nil
	}
	if _, err := p.fileInfo(id); err != nil {
		if errors.Is(err, uploads.ErrMissing) {
			return nil
		}
		return err
	}
	err := p.root.Remove(id)
	if errors.Is(err, fs.ErrNotExist) {
		return nil
	}
	return err
}

func (p *Provider) Exists(ctx context.Context, id string) (bool, error) {
	if err := ctx.Err(); err != nil {
		return false, err
	}
	if !validation.IsUUID(id) {
		return false, nil
	}
	_, err := p.fileInfo(id)
	if errors.Is(err, uploads.ErrMissing) {
		return false, nil
	}
	return err == nil, err
}

func (p *Provider) fileInfo(id string) (fs.FileInfo, error) {
	info, err := p.root.Lstat(id)
	if errors.Is(err, fs.ErrNotExist) {
		return nil, uploads.ErrMissing
	}
	if err != nil {
		return nil, err
	}
	if !info.Mode().IsRegular() {
		return nil, uploads.ErrMissing
	}
	return info, nil
}

func (p *Provider) Ping(ctx context.Context) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	name := ".probe-" + uuid.New()
	f, err := p.root.OpenFile(name, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
	if err != nil {
		return err
	}
	return errors.Join(f.Close(), p.root.Remove(name))
}

func (p *Provider) Close() error { return p.root.Close() }
