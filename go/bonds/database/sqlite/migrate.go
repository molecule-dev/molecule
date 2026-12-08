package sqlite

import (
	"context"
	"io/fs"

	"github.com/molecule-dev/molecule/go/bonds/database/internal/sqlmigration"
	"github.com/molecule-dev/molecule/go/core/database"
)

// RunMigrations applies SQL to this pool with an atomic migration ledger.
func (p *Pool) RunMigrations(ctx context.Context, files fs.FS, dir string, opts database.MigrationOptions) error {
	return sqlmigration.Apply(ctx, p, sqlmigration.Dialect{Execute: executeDDL}, files, dir, opts)
}

func (p *Pool) SQLCapabilities() database.SQLCapabilities {
	capabilities := database.SQLCapabilities{
		database.ForeignKeyAction:   {Support: database.SQLNative, Note: "SQLite enforces foreign-key actions with PRAGMA foreign_keys enabled."},
		database.PartialIndex:       {Support: database.SQLNative, Note: "SQLite supports partial indexes after PostgreSQL syntax translation."},
		database.UniquePartialIndex: {Support: database.SQLNative, Note: "SQLite enforces uniqueness only on rows matching the index predicate."},
	}
	if p.disableForeignKeys {
		capabilities[database.ForeignKeyAction] = database.SQLCapability{Support: database.SQLUnsupported, Note: "Foreign-key enforcement is disabled for this pool."}
	}
	return capabilities
}
