package postgresql

import (
	"context"
	"io/fs"

	"github.com/molecule-dev/molecule/go/bonds/database/internal/sqlmigration"
	"github.com/molecule-dev/molecule/go/core/database"
)

// RunMigrations applies SQL to this pool with an atomic migration ledger.
func (p *Pool) RunMigrations(ctx context.Context, files fs.FS, dir string, opts database.MigrationOptions) error {
	return sqlmigration.Apply(ctx, p, sqlmigration.Dialect{PostgreSQL: true}, files, dir, opts)
}

func (*Pool) SQLCapabilities() database.SQLCapabilities {
	return database.SQLCapabilities{
		database.ForeignKeyAction:   {Support: database.SQLNative, Note: "PostgreSQL natively enforces the configured foreign-key actions."},
		database.PartialIndex:       {Support: database.SQLNative, Note: "PostgreSQL applies partial index statements as written."},
		database.UniquePartialIndex: {Support: database.SQLNative, Note: "PostgreSQL enforces uniqueness only on rows matching the index predicate."},
	}
}
