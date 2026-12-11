package sqlite

import (
	"context"
	"errors"
	"os"
	"path/filepath"

	"github.com/molecule-dev/molecule/go/bonds/database/internal/lifecycle"
	"github.com/molecule-dev/molecule/go/core/processlifecycle"
	"github.com/molecule-dev/molecule/go/core/secrets"
)

const defaultPath = "./data/app.db"

// ConfigFromEnvironment reads SQLITE_PATH, with a local file as the default.
func ConfigFromEnvironment() Config {
	path := os.Getenv("SQLITE_PATH")
	if path == "" {
		path = defaultPath
	}
	return Config{Path: path}
}

// OpenFromEnvironment opens the configured database, creating its parent directory if necessary.
func OpenFromEnvironment(ctx context.Context) (*Pool, error) {
	cfg := ConfigFromEnvironment()
	if cfg.Path != ":memory:" {
		if err := os.MkdirAll(filepath.Dir(cfg.Path), 0700); err != nil {
			return nil, errors.New("sqlite: could not create the database directory")
		}
	}
	return OpenConfig(ctx, cfg)
}

// SecretDefinitions describes settings without reading their values.
func SecretDefinitions() []secrets.Definition {
	required, path := false, defaultPath
	return []secrets.Definition{{
		Key:         "SQLITE_PATH",
		Description: "SQLite database path — Filesystem path of the SQLite database file (created on first run).",
		Required:    &required,
		Example:     path,
		Default:     &path,
	}}
}

// RegisterLifecycle connects the application readiness probe and ordered shutdown to this pool.
func (p *Pool) RegisterLifecycle(bindings *processlifecycle.Bindings) (func(), error) {
	return lifecycle.Register(bindings, p, "SQLite accepts a query")
}
