package pglite

import (
	"context"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"path"
	"regexp"
	"slices"
	"strings"

	"github.com/jackc/pgx/v5/pgconn"
	"github.com/molecule-dev/molecule/go/bonds/database/internal/sqlmigration"
	"github.com/molecule-dev/molecule/go/core/database"
)

// MigrationLedger is shared with the published PGlite provider.
const MigrationLedger = sqlmigration.LedgerTable
const maxMigrationBytes = 8 << 20

type Migration struct {
	Name string
	SQL  string
}

type MigrationStatus string

const (
	MigrationApplied        MigrationStatus = "applied"
	MigrationAlreadyApplied MigrationStatus = "already-applied"
	MigrationAdopted        MigrationStatus = "adopted"
	MigrationRetryable      MigrationStatus = "retryable-duplicate"
)

type MigrationResult struct {
	Name   string
	Status MigrationStatus
}

type migrationFileError struct {
	name  string
	cause error
}

func (e migrationFileError) Error() string { return fmt.Sprintf("migration %q failed", e.name) }
func (e migrationFileError) Unwrap() error { return e.cause }

var duplicateDDLFallback = regexp.MustCompile(`(?i)already exists|duplicate (column|key|object) name|multiple primary keys for table`)
var errDuplicateMigration = errors.New("pglite: duplicate migration statement")

// IsIdempotencyError identifies duplicate-object errors for legacy PGlite migrations.
func IsIdempotencyError(err error) bool {
	var pgErr *pgconn.PgError
	if !errors.As(err, &pgErr) {
		return err != nil && duplicateDDLFallback.MatchString(err.Error())
	}
	switch pgErr.Code {
	case "42P07", "42701", "42710", "42P06", "42P04", "42723":
		return true
	case "42P16":
		return strings.HasPrefix(strings.ToLower(pgErr.Message), "multiple primary keys for table ")
	default:
		return false
	}
}

// ApplyMigrations runs SQL files in name order. Each file and its ledger entry
// commit together. Failed files roll back and are reported together after the
// remaining files have run. A duplicate on a ledgerless legacy database is
// adopted. A later duplicate is reported as retryable and has no ledger entry.
func (p *Pool) ApplyMigrations(ctx context.Context, files []Migration) ([]MigrationResult, error) {
	if len(files) == 0 {
		return nil, nil
	}
	ordered := slices.Clone(files)
	for _, file := range ordered {
		if !fs.ValidPath(file.Name) || file.Name == "." || path.Base(file.Name) != file.Name || len(file.SQL) > maxMigrationBytes {
			return nil, fmt.Errorf("%w: expected named SQL files of at most %d bytes", database.ErrMigration, maxMigrationBytes)
		}
	}
	slices.SortStableFunc(ordered, func(a, b Migration) int { return strings.Compare(a.Name, b.Name) })
	adopting, err := p.openMigrationLedger(ctx)
	if err != nil {
		return nil, migrationFileError{MigrationLedger, errors.Join(database.ErrMigration, err)}
	}
	var failures []error
	results := make([]MigrationResult, 0, len(ordered))
	for _, file := range ordered {
		if ctx.Err() != nil {
			failures = append(failures, ctx.Err())
			break
		}
		status, err := p.applyMigration(ctx, file, adopting)
		if err != nil {
			failures = append(failures, migrationFileError{file.Name, err})
			continue
		}
		results = append(results, MigrationResult{Name: file.Name, Status: status})
	}
	if len(failures) != 0 {
		return results, fmt.Errorf("%w: %w", database.ErrMigration, errors.Join(failures...))
	}
	return results, nil
}

func (p *Pool) openMigrationLedger(ctx context.Context) (bool, error) {
	var adopting bool
	err := p.WithinTransaction(ctx, func(ctx context.Context, tx database.Transaction) error {
		if err := sqlmigration.LockPostgreSQLLedger(ctx, tx); err != nil {
			return err
		}
		rows, err := tx.Query(ctx, `SELECT to_regclass($1) IS NULL AND EXISTS (
			SELECT 1 FROM information_schema.tables WHERE table_schema = current_schema() AND table_type = 'BASE TABLE')`, `"`+MigrationLedger+`"`)
		if err != nil {
			return err
		}
		adopting = rows.Values[0][0] == true
		_, err = tx.Exec(ctx, `CREATE TABLE IF NOT EXISTS "`+MigrationLedger+`" ("file" TEXT PRIMARY KEY, "applied_at" TIMESTAMPTZ NOT NULL DEFAULT now())`)
		return err
	})
	return adopting, err
}

func (p *Pool) applyMigration(ctx context.Context, file Migration, adopting bool) (MigrationStatus, error) {
	status := MigrationApplied
	err := p.WithinTransaction(ctx, func(ctx context.Context, tx database.Transaction) error {
		if err := sqlmigration.LockPostgreSQLLedger(ctx, tx); err != nil {
			return err
		}
		rows, err := tx.Query(ctx, `SELECT "file" FROM "`+MigrationLedger+`" WHERE "file" = $1`, file.Name)
		if err != nil {
			return err
		}
		if len(rows.Values) > 0 {
			status = MigrationAlreadyApplied
			return nil
		}
		statement, err := sqlmigration.WithoutTransactionWrapper(file.SQL)
		if err != nil {
			return err
		}
		if statement != "" {
			if _, err := tx.Exec(ctx, statement); err != nil {
				if IsIdempotencyError(err) {
					return errDuplicateMigration
				}
				return err
			}
		}
		return recordMigration(ctx, tx, file.Name)
	})
	if err != errDuplicateMigration {
		return status, err
	}
	if err := ctx.Err(); err != nil {
		return status, err
	}
	if !adopting {
		return MigrationRetryable, nil
	}
	err = p.WithinTransaction(ctx, func(ctx context.Context, tx database.Transaction) error {
		if err := sqlmigration.LockPostgreSQLLedger(ctx, tx); err != nil {
			return err
		}
		return recordMigration(ctx, tx, file.Name)
	})
	return MigrationAdopted, err
}

func recordMigration(ctx context.Context, tx database.Transaction, name string) error {
	_, err := tx.Exec(ctx, `INSERT INTO "`+MigrationLedger+`" ("file", "applied_at") VALUES ($1, CURRENT_TIMESTAMP) ON CONFLICT DO NOTHING`, name)
	return err
}

// CreateMigrator reads ordinary .sql files from a caller-provided filesystem.
// A missing directory represents an empty migration set.
func (p *Pool) CreateMigrator(files fs.FS, directory string) func(context.Context) ([]MigrationResult, error) {
	return func(ctx context.Context) ([]MigrationResult, error) {
		if files == nil || !fs.ValidPath(directory) {
			return nil, fmt.Errorf("%w: invalid migration directory", database.ErrMigration)
		}
		entries, err := fs.ReadDir(files, directory)
		if errors.Is(err, fs.ErrNotExist) {
			return nil, nil
		}
		if err != nil {
			return nil, fmt.Errorf("%w: could not read the migration directory: %w", database.ErrMigration, err)
		}
		var migrations []Migration
		for _, entry := range entries {
			if entry.IsDir() || !strings.HasSuffix(entry.Name(), ".sql") {
				continue
			}
			if entry.Type()&fs.ModeType != 0 {
				return nil, fmt.Errorf("%w: expected ordinary SQL migration files", database.ErrMigration)
			}
			file, err := files.Open(path.Join(directory, entry.Name()))
			if err != nil {
				return nil, migrationFileError{entry.Name(), errors.Join(database.ErrMigration, err)}
			}
			data, err := io.ReadAll(io.LimitReader(file, maxMigrationBytes+1))
			if err = errors.Join(err, file.Close()); err != nil {
				return nil, migrationFileError{entry.Name(), errors.Join(database.ErrMigration, err)}
			}
			if len(data) > maxMigrationBytes {
				return nil, fmt.Errorf("%w: migration %q exceeds %d bytes", database.ErrMigration, entry.Name(), maxMigrationBytes)
			}
			migrations = append(migrations, Migration{Name: entry.Name(), SQL: string(data)})
		}
		return p.ApplyMigrations(ctx, migrations)
	}
}
