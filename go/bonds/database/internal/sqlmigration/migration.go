// Package sqlmigration applies transactionally recorded SQL migrations.
package sqlmigration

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

	"github.com/molecule-dev/molecule/go/bonds/database/internal/sqlcode"
	"github.com/molecule-dev/molecule/go/core/database"
)

const LedgerTable = "_molecule_migrations"
const maxFileBytes = 8 << 20

var namespacePattern = regexp.MustCompile(`^[a-zA-Z0-9_-]{1,128}$`)
var beginWrapper = regexp.MustCompile(`(?i)^(?:BEGIN(?: (?:DEFERRED|IMMEDIATE|EXCLUSIVE))?(?: TRANSACTION| WORK)?|START TRANSACTION)$`)
var endWrapper = regexp.MustCompile(`(?i)^(?:COMMIT|END)(?: TRANSACTION| WORK)?$`)

type Dialect struct {
	// PostgreSQL uses a transaction-scoped advisory lock. SQLite's pool already
	// reserves the writer with BEGIN IMMEDIATE.
	PostgreSQL bool
	Execute    func(context.Context, database.Transaction, string) error
}

type failure struct {
	detail string
	cause  error
}

func (e *failure) Error() string        { return "database: " + e.detail }
func (e *failure) Unwrap() error        { return e.cause }
func (e *failure) Is(target error) bool { return target == database.ErrMigration }

func Apply(ctx context.Context, pool database.InteractivePool, dialect Dialect, files fs.FS, dir string, options database.MigrationOptions) error {
	if files == nil || !fs.ValidPath(dir) || options.Namespace != "" && !namespacePattern.MatchString(options.Namespace) {
		return &failure{detail: "invalid migration directory or namespace"}
	}
	for _, companion := range options.LegacyDirectories {
		if !fs.ValidPath(companion) {
			return &failure{detail: "invalid legacy migration directory"}
		}
	}
	entries, err := fs.ReadDir(files, dir)
	if err != nil {
		return &failure{detail: "could not read the migration directory", cause: err}
	}
	var scripts []string
	for _, entry := range entries {
		if !entry.IsDir() && strings.HasSuffix(entry.Name(), ".sql") {
			if entry.Type()&fs.ModeSymlink != 0 || !fs.ValidPath(entry.Name()) || path.Base(entry.Name()) != entry.Name() {
				return &failure{detail: "migration entries must be ordinary SQL files"}
			}
			scripts = append(scripts, entry.Name())
		}
	}
	if len(scripts) == 0 {
		return nil
	}
	slices.Sort(scripts)
	err = pool.WithinTransaction(ctx, func(ctx context.Context, tx database.Transaction) error {
		if err := setupLedger(ctx, tx, dialect); err != nil {
			return &failure{detail: "could not prepare the migration ledger", cause: err}
		}
		for _, name := range scripts {
			if err := applyFile(ctx, tx, dialect, files, dir, name, options); err != nil {
				if errors.Is(err, database.ErrAmbiguousMigration) {
					return &failure{detail: fmt.Sprintf("confirm the original namespace for migration %q before retrying", name), cause: err}
				}
				return &failure{detail: fmt.Sprintf("could not apply migration %q", name), cause: err}
			}
		}
		return nil
	})
	if err != nil && !errors.Is(err, database.ErrMigration) {
		return &failure{detail: "could not complete the migration transaction", cause: err}
	}
	return err
}

func setupLedger(ctx context.Context, tx database.Transaction, dialect Dialect) error {
	timestamp := "TEXT NOT NULL"
	if dialect.PostgreSQL {
		if err := LockPostgreSQLLedger(ctx, tx); err != nil {
			return err
		}
		timestamp = "TIMESTAMPTZ NOT NULL DEFAULT now()"
	}
	if _, err := tx.Exec(ctx, `CREATE TABLE IF NOT EXISTS "`+LedgerTable+`" ("file" TEXT PRIMARY KEY, "applied_at" `+timestamp+`, "namespace" TEXT)`); err != nil {
		return err
	}
	schema, ok := tx.(database.SchemaInspector)
	if !ok {
		return errors.New("migration transaction cannot inspect the ledger")
	}
	cols, err := schema.TableColumns(ctx, LedgerTable)
	if err != nil || slices.Contains(cols, "namespace") {
		return err
	}
	_, err = tx.Exec(ctx, `ALTER TABLE "`+LedgerTable+`" ADD COLUMN "namespace" TEXT`)
	return err
}

// LockPostgreSQLLedger serializes compatible migration runners on the same engine.
func LockPostgreSQLLedger(ctx context.Context, tx database.Transaction) error {
	_, err := tx.Exec(ctx, `SELECT pg_advisory_xact_lock(1970032012, 1489881475)`)
	return err
}

func applyFile(ctx context.Context, tx database.Transaction, dialect Dialect, files fs.FS, dir, name string, options database.MigrationOptions) error {
	key := name
	if options.Namespace != "" {
		key = options.Namespace + "/" + name
	}
	rows, err := tx.Query(ctx, `SELECT "file", "namespace" FROM "`+LedgerTable+`" WHERE "file" IN ($1, $2)`, key, name)
	if err != nil {
		return err
	}
	var legacy, applied bool
	for _, row := range rows.Values {
		applied = applied || row[0] == key
		legacy = legacy || row[0] == name && row[1] == nil
	}
	if legacy && (!applied || key == name && options.LegacyDirectories != nil) {
		if options.LegacyDirectories == nil || hasCompanion(files, name, options.LegacyDirectories) {
			return database.ErrAmbiguousMigration
		}
		_, err := tx.Exec(ctx, `UPDATE "`+LedgerTable+`" SET "file" = $1, "namespace" = $2 WHERE "file" = $3`, key, options.Namespace, name)
		return err
	}
	if applied {
		return nil
	}
	file, err := files.Open(path.Join(dir, name))
	if err != nil {
		return err
	}
	script, err := io.ReadAll(io.LimitReader(file, maxFileBytes+1))
	if err = errors.Join(err, file.Close()); err != nil {
		return err
	}
	if len(script) > maxFileBytes {
		return errors.New("SQL migration exceeds the maximum file size")
	}
	statement, err := WithoutTransactionWrapper(string(script))
	if err != nil {
		return err
	}
	if statement != "" {
		if dialect.Execute == nil {
			_, err = tx.Exec(ctx, statement)
		} else {
			err = dialect.Execute(ctx, tx, statement)
		}
		if err != nil {
			return err
		}
	}
	_, err = tx.Exec(ctx, `INSERT INTO "`+LedgerTable+`" ("file", "applied_at", "namespace") VALUES ($1, CURRENT_TIMESTAMP, $2)`, key, options.Namespace)
	return err
}

// WithoutTransactionWrapper removes a dump's outer BEGIN and COMMIT statements.
func WithoutTransactionWrapper(script string) (string, error) {
	var first, last sqlcode.Statement
	for statement := range sqlcode.Statements(script) {
		if first.Command == "" {
			first = statement
			switch sqlcode.FirstWord(first.Command) {
			case "BEGIN", "START":
			default:
				return strings.TrimSpace(script), nil
			}
		}
		last = statement
	}
	if first.Command == "" {
		return "", nil
	}
	if !beginWrapper.MatchString(strings.Join(strings.Fields(first.Command), " ")) ||
		!endWrapper.MatchString(strings.Join(strings.Fields(last.Command), " ")) || last.Offset < first.End {
		return "", database.ErrTransactionSQL
	}
	return strings.TrimSpace(script[first.End:last.Offset]), nil
}

func hasCompanion(files fs.FS, name string, directories []string) bool {
	for _, dir := range directories {
		if _, err := fs.Stat(files, path.Join(dir, name)); !errors.Is(err, fs.ErrNotExist) {
			return true
		}
	}
	return false
}
