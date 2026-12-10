//go:build !js

package mysql

import (
	"context"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"path"
	"regexp"
	"strings"

	native "github.com/go-sql-driver/mysql"

	"github.com/molecule-dev/molecule/go/bonds/database/internal/transaction"
	"github.com/molecule-dev/molecule/go/core/database"
)

const migrationLedger = "_molecule_migrations"
const maxMigrationBytes = 8 << 20

var migrationNamespace = regexp.MustCompile(`^[A-Za-z0-9_-]{1,128}$`)

var _ database.MigrationProvider = (*Pool)(nil)
var _ database.StartupSchema = (*Pool)(nil)

// ErrIncompleteMigration indicates a previous attempt started a file but could
// not record completion. MySQL DDL commits independently of the ledger.
var ErrIncompleteMigration = errors.New("mysql: confirm the schema after an interrupted migration before retrying")

// RunMigrations applies trusted SQL files in lexical order under a database-scoped lock.
func (p *Pool) RunMigrations(ctx context.Context, files fs.FS, dir string, options database.MigrationOptions) error {
	if transaction.PoolInContext(ctx, p) {
		return database.ErrNestedTransaction
	}
	if files == nil || !fs.ValidPath(dir) || options.Namespace != "" && !migrationNamespace.MatchString(options.Namespace) {
		return migrationError("invalid directory or namespace", nil)
	}
	for _, legacy := range options.LegacyDirectories {
		if !fs.ValidPath(legacy) {
			return migrationError("invalid legacy directory", nil)
		}
	}
	entries, err := fs.ReadDir(files, dir)
	if err != nil {
		return migrationError("could not read the migration directory", err)
	}
	var names []string
	for _, entry := range entries {
		name := entry.Name()
		if entry.IsDir() || !strings.HasSuffix(name, ".sql") {
			continue
		}
		if entry.Type()&fs.ModeSymlink != 0 || !fs.ValidPath(name) || path.Base(name) != name || len(options.Namespace)+len(name)+1 > 512 {
			return migrationError("migration entries must be ordinary SQL files with valid names", nil)
		}
		names = append(names, name)
	}
	if len(names) == 0 {
		return nil
	}
	conn, err := p.lockMigrationConnection(ctx)
	if err != nil {
		return err
	}
	defer conn.Close()
	if err = prepareMigrationLedger(ctx, conn); err != nil {
		return migrationError("could not prepare the migration ledger", err)
	}
	for _, name := range names {
		if err := applyMySQLMigration(ctx, conn, files, dir, name, options); err != nil {
			return migrationError(fmt.Sprintf("could not apply migration %q", name), err)
		}
	}
	return nil
}

func (p *Pool) lockMigrationConnection(ctx context.Context) (database.Connection, error) {
	conn, err := p.Connect(ctx)
	if err != nil {
		return nil, migrationError("could not reserve a migration connection", err)
	}
	locked, err := conn.Query(ctx, `SELECT GET_LOCK(CONCAT('mol-migrate:', LEFT(SHA2(DATABASE(), 256), 48)), 15)`)
	if err != nil || len(locked.Values) != 1 || len(locked.Values[0]) != 1 || locked.Values[0][0] != int64(1) {
		_ = conn.Close()
		return nil, migrationError("could not lock the selected database", err)
	}
	if _, err = conn.Exec(ctx, `SET SESSION sql_mode = CONCAT_WS(',', NULLIF(@@sql_mode, ''), 'ANSI_QUOTES', 'NO_BACKSLASH_ESCAPES')`); err != nil {
		_ = conn.Close()
		return nil, migrationError("could not set the migration SQL mode", err)
	}
	return conn, nil
}

// ApplyStartupSchema runs the application's idempotent DDL outside a data
// transaction under the same database lock as file migrations.
func (p *Pool) ApplyStartupSchema(ctx context.Context, schema []string) error {
	var statements []migrationStatement
	for _, source := range schema {
		utcTimestamps := mapDDL(source, func(code string) string {
			return timeTypeDDL.ReplaceAllString(code, "DATETIME(6)")
		})
		compiled, err := compileMySQLMigration(utcTimestamps)
		if err != nil {
			return migrationError("could not compile startup DDL", err)
		}
		for _, statement := range compiled {
			if !strings.HasPrefix(strings.ToUpper(statement.sql), "CREATE TABLE IF NOT EXISTS ") && statement.skipError != 1061 {
				return migrationError("startup DDL must be repeatable", ErrUnsupportedDDL)
			}
			statements = append(statements, statement)
		}
	}
	if len(statements) == 0 {
		return nil
	}
	conn, err := p.lockMigrationConnection(ctx)
	if err != nil {
		return err
	}
	defer conn.Close()
	return executeMigrationDDL(ctx, conn, statements)
}

func migrationError(detail string, cause error) error {
	return &migrationFailure{detail: detail, cause: cause}
}

type migrationFailure struct {
	detail string
	cause  error
}

func (failure *migrationFailure) Error() string {
	detail := "mysql: " + failure.detail
	for _, reported := range []error{ErrUnsupportedDDL, ErrIncompleteMigration, database.ErrAmbiguousMigration, database.ErrTransactionSQL} {
		if errors.Is(failure.cause, reported) {
			return detail + ": " + failure.cause.Error()
		}
	}
	return detail
}
func (failure *migrationFailure) Unwrap() error { return failure.cause }
func (*migrationFailure) Is(target error) bool  { return target == database.ErrMigration }

func prepareMigrationLedger(ctx context.Context, conn database.Connection) error {
	if _, err := conn.Exec(ctx, `CREATE TABLE IF NOT EXISTS `+migrationLedger+` (
		file VARCHAR(512) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin PRIMARY KEY,
		applied_at VARCHAR(40) NOT NULL,
		namespace VARCHAR(128),
		pending BOOLEAN NOT NULL DEFAULT FALSE
	)`); err != nil {
		return err
	}
	for _, column := range []struct{ name, definition string }{
		{"namespace", "VARCHAR(128)"},
		{"pending", "BOOLEAN NOT NULL DEFAULT FALSE"},
	} {
		rows, err := conn.Query(ctx, `SELECT 1 FROM information_schema.columns
			WHERE table_schema = DATABASE() AND table_name = $1 AND column_name = $2`, migrationLedger, column.name)
		if err != nil {
			return err
		}
		if len(rows.Values) == 0 {
			if _, err := conn.Exec(ctx, "ALTER TABLE "+migrationLedger+" ADD COLUMN "+column.name+" "+column.definition); err != nil {
				return err
			}
		}
	}
	return nil
}

func applyMySQLMigration(ctx context.Context, conn database.Connection, files fs.FS, dir, name string, opts database.MigrationOptions) error {
	key := name
	if opts.Namespace != "" {
		key = opts.Namespace + "/" + name
	}
	ledger, err := conn.Query(ctx, `SELECT file, namespace, pending FROM `+migrationLedger+` WHERE BINARY file IN ($1, $2)`, key, name)
	if err != nil {
		return err
	}
	var applied, legacy bool
	for _, row := range ledger.Values {
		isLegacy := row[0] == name && row[1] == nil
		if (row[0] == key || isLegacy) && row[2] != int64(0) {
			return ErrIncompleteMigration
		}
		if row[0] == key {
			applied = true
		}
		legacy = legacy || isLegacy
	}
	if legacy && (!applied || key == name && opts.LegacyDirectories != nil) {
		if opts.LegacyDirectories == nil {
			return database.ErrAmbiguousMigration
		}
		for _, companion := range opts.LegacyDirectories {
			if _, err := fs.Stat(files, path.Join(companion, name)); !errors.Is(err, fs.ErrNotExist) {
				return database.ErrAmbiguousMigration
			}
		}
		_, err := conn.Exec(ctx, `UPDATE `+migrationLedger+` SET file = $1, namespace = $2 WHERE BINARY file = $3`, key, opts.Namespace, name)
		return err
	}
	if applied {
		return nil
	}
	file, err := files.Open(path.Join(dir, name))
	if err != nil {
		return err
	}
	body, readErr := io.ReadAll(io.LimitReader(file, maxMigrationBytes+1))
	if err := errors.Join(readErr, file.Close()); err != nil {
		return err
	}
	if len(body) > maxMigrationBytes {
		return errors.New("mysql: migration exceeds the maximum file size")
	}
	statements, err := compileMySQLMigration(string(body))
	if err != nil {
		return err
	}
	if _, err = conn.Exec(ctx, `INSERT INTO `+migrationLedger+` (file, applied_at, namespace, pending)
		VALUES ($1, UTC_TIMESTAMP(), $2, TRUE)`, key, opts.Namespace); err != nil {
		return err
	}
	if err := executeMigrationDDL(ctx, conn, statements); err != nil {
		return err
	}
	_, err = conn.Exec(ctx, `UPDATE `+migrationLedger+` SET applied_at = UTC_TIMESTAMP(), pending = FALSE WHERE BINARY file = $1`, key)
	return err
}

func executeMigrationDDL(ctx context.Context, conn database.Connection, statements []migrationStatement) error {
	for _, stmt := range statements {
		if _, err := conn.Exec(ctx, stmt.sql); err != nil {
			var dbError *native.MySQLError
			if !errors.As(err, &dbError) || stmt.skipError == 0 || stmt.skipError != dbError.Number {
				return err
			}
		}
	}
	return nil
}
