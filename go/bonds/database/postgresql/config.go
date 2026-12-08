package postgresql

import (
	"context"
	"errors"
	"os"
	"strconv"
	"strings"

	"github.com/molecule-dev/molecule/go/bonds/database/internal/lifecycle"
	"github.com/molecule-dev/molecule/go/core/processlifecycle"
	"github.com/molecule-dev/molecule/go/core/secrets"
)

// ConfigFromEnvironment reads the resolved application settings without dialing the database.
func ConfigFromEnvironment() (Config, error) {
	address := os.Getenv("DATABASE_URL")
	if strings.TrimSpace(address) == "" {
		return Config{}, errors.New("postgresql: DATABASE_URL is not set")
	}
	const defaultMaxConnections = 10
	maxConnections := int64(defaultMaxConnections)
	if raw := os.Getenv("DATABASE_POOL_MAX"); raw != "" {
		value, err := strconv.ParseInt(strings.TrimSpace(raw), 10, 32)
		if err != nil || value <= 0 {
			return Config{}, errors.New("postgresql: DATABASE_POOL_MAX must be a positive integer")
		}
		maxConnections = value
	}
	return Config{URL: address, MaxConnections: int32(maxConnections)}, nil
}

// OpenFromEnvironment opens the configured pool after application secrets are resolved.
func OpenFromEnvironment(ctx context.Context) (*Pool, error) {
	cfg, err := ConfigFromEnvironment()
	if err != nil {
		return nil, err
	}
	return OpenConfig(ctx, cfg)
}

// SecretDefinitions describes settings without reading their values.
func SecretDefinitions() []secrets.Definition {
	required, local := true, "postgres://molecule:molecule@127.0.0.1:5432/myapp"
	return []secrets.Definition{{
		Key:         "DATABASE_URL",
		Description: "PostgreSQL connection URL — Postgres connection string; locally, use the Docker Compose default. Provisioned automatically in molecule.dev sandboxes.",
		Required:    &required,
		Example:     "postgres://user:pass@localhost:5432/myapp",
		Default:     &local,
	}}
}

// RegisterLifecycle connects the application readiness probe and ordered shutdown to this pool.
func (p *Pool) RegisterLifecycle(bindings *processlifecycle.Bindings) (func(), error) {
	return lifecycle.Register(bindings, p, "PostgreSQL accepts a query")
}
