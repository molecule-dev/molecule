// Package file implements a transactional local mailbox over a private SQLite store.
package file

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/database/sqlite"
	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/core/paracrine"
)

type Config struct {
	RootDir string
	Clock   func() time.Time
}

type Store struct {
	pool *sqlite.Pool
	root string
	now  func() time.Time
}

var _ paracrine.Provider = (*Store)(nil)

func Open(ctx context.Context, config Config) (*Store, error) {
	root := config.RootDir
	if root == "" {
		root = os.Getenv("PARACRINE_DIR")
	}
	if root == "" {
		home, err := os.UserHomeDir()
		if err != nil {
			return nil, fmt.Errorf("paracrine: resolve home directory: %w", err)
		}
		root = filepath.Join(home, ".agents", "paracrine")
	}
	root, err := filepath.Abs(root)
	if err != nil {
		return nil, err
	}
	if err := os.MkdirAll(root, 0o700); err != nil {
		return nil, err
	}
	dir, err := os.Lstat(root)
	if err != nil {
		return nil, err
	}
	if !dir.IsDir() || dir.Mode().Perm()&0o077 != 0 {
		return nil, errors.New("paracrine: store root must be a private directory")
	}
	filename := filepath.Join(root, "paracrine.sqlite")
	if err := secureFile(filename); err != nil {
		return nil, err
	}
	pool, err := sqlite.OpenConfig(ctx, sqlite.Config{Path: filename})
	if err != nil {
		return nil, err
	}
	if _, err = pool.Exec(ctx, "PRAGMA synchronous = FULL"); err == nil {
		err = pool.WithinTransaction(ctx, func(ctx context.Context, tx database.Transaction) error {
			_, err := tx.Exec(ctx, schema)
			return err
		})
	}
	if err != nil {
		return nil, errors.Join(err, pool.Close())
	}
	now := config.Clock
	if now == nil {
		now = time.Now
	}
	store := &Store{pool: pool, root: root, now: now}
	if err := store.importLegacy(ctx); err != nil {
		return nil, errors.Join(err, pool.Close())
	}
	return store, nil
}

func secureFile(filename string) error {
	file, err := os.OpenFile(filename, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o600)
	if err == nil {
		return file.Close()
	}
	if !errors.Is(err, os.ErrExist) {
		return err
	}
	info, err := os.Lstat(filename)
	if err != nil {
		return err
	}
	if !info.Mode().IsRegular() || info.Mode().Perm()&0o077 != 0 {
		return errors.New("paracrine: database must be a private regular file")
	}
	return nil
}

func (*Store) Name() string   { return "file" }
func (s *Store) Close() error { return s.pool.Close() }
