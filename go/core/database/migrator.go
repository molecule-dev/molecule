package database

import (
	"context"
	"errors"
	"fmt"
	"io/fs"

	"github.com/molecule-dev/molecule/go/infrastructure/bond"
)

const MigratorCategory = "database-migrator"

var ErrMigrator = errors.New("database: configure a default migrator")
var ErrMigration = errors.New("database: migration failed")
var ErrAmbiguousMigration = errors.New("database: the legacy migration has no unambiguous namespace owner")

type MigrationOptions struct {
	Namespace         string
	LegacyDirectories []string
}

// Migrator applies ordered SQL from a caller-controlled filesystem.
type Migrator func(context.Context, fs.FS, string, MigrationOptions) error

// MigrationProvider can apply migration files on its own database pool.
type MigrationProvider interface {
	RunMigrations(context.Context, fs.FS, string, MigrationOptions) error
}

func SetMigrator(registry *bond.Registry, migrate Migrator) error {
	return bond.Replace(registry, MigratorCategory, migrate)
}

func GetMigrator(registry *bond.Registry) (Migrator, error) {
	migrate, err := bond.RequireSingleton[Migrator](registry, MigratorCategory)
	if err != nil {
		return nil, fmt.Errorf("%w: %w", ErrMigrator, err)
	}
	return migrate, nil
}

func HasMigrator(registry *bond.Registry) bool {
	_, found := bond.GetSingleton[Migrator](registry, MigratorCategory)
	return found
}

func RunMigrations(ctx context.Context, registry *bond.Registry, files fs.FS, directory string, options MigrationOptions) error {
	if _, active := ActiveTransaction(ctx, registry); active {
		return ErrNestedTransaction
	}
	migrate, err := GetMigrator(registry)
	if err != nil {
		return err
	}
	return migrate(ctx, files, directory, options)
}
