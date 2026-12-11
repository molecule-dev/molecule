package duckdb

import (
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"path"
	"regexp"
	"slices"
	"strings"

	"github.com/molecule-dev/molecule/go/bonds/database/internal/sqlcode"
	"github.com/molecule-dev/molecule/go/bonds/database/internal/transaction"
	"github.com/molecule-dev/molecule/go/core/database"
)

const maxMigrationBytes = 16 << 20

const migrationLedgerSQL = `CREATE TABLE IF NOT EXISTS _molecule_migrations (
	"file" VARCHAR PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL DEFAULT now(), namespace VARCHAR, signature VARCHAR
)`

var (
	ErrMigration   = errors.New("duckdb: could not read or record a migration")
	ErrUnsupported = errors.New("duckdb: migration uses an unsupported SQL feature")
	ErrDrift       = errors.New("duckdb: an applied migration has changed")
	foreignAction  = regexp.MustCompile(`(?i)\bON\s+(DELETE|UPDATE)\s+(CASCADE|SET\s+(NULL|DEFAULT))\b`)
	jsonbType      = regexp.MustCompile(`(?i)\bjsonb\b`)
	migrationBegin = regexp.MustCompile(`(?i)^(BEGIN(\s+(WORK|TRANSACTION))?|START\s+TRANSACTION)$`)
	migrationEnd   = regexp.MustCompile(`(?i)^(COMMIT|END)(\s+(WORK|TRANSACTION))?$`)
)

// TranslateMigration checks constraints whose semantics cannot safely be dropped.
func TranslateMigration(input string) (string, error) {
	// The migrator owns its transaction and the associated ledger write.
	// Keep one conventional outer wrapper's contents in that transaction.
	statements := slices.Collect(sqlcode.Statements(input))
	if len(statements) >= 2 {
		first, last := statements[0], statements[len(statements)-1]
		if migrationBegin.MatchString(first.Command) && migrationEnd.MatchString(last.Command) {
			input = input[first.End:last.Offset]
		}
	}
	if err := transaction.CheckSQL(input); err != nil {
		return "", err
	}
	if foreignAction.MatchString(indexMask(input)) {
		return "", fmt.Errorf("%w: cascading and automatic foreign-key actions", ErrUnsupported)
	}
	var indexes strings.Builder
	last := 0
	for statement := range sqlcode.Statements(input) {
		result, err := rewriteIndex(input[statement.Offset:statement.End])
		if err != nil {
			return "", err
		}
		indexes.WriteString(input[last:statement.Offset])
		indexes.WriteString(result)
		last = statement.End
	}
	indexes.WriteString(input[last:])
	var output strings.Builder
	for span := range sqlcode.Spans(indexes.String()) {
		if span.Code {
			output.WriteString(jsonbType.ReplaceAllString(span.Text, "json"))
		} else {
			output.WriteString(span.Text)
		}
	}
	return output.String(), nil
}

type migration struct {
	name, statements, signature string
}

func migrationFiles(root fs.FS, dir string) ([]migration, error) {
	if root == nil || !fs.ValidPath(dir) {
		return nil, ErrMigration
	}
	entries, err := fs.ReadDir(root, dir)
	if err != nil {
		return nil, ErrMigration
	}
	var scripts []migration
	for _, entry := range entries {
		if entry.IsDir() || !strings.HasSuffix(entry.Name(), ".sql") {
			continue
		}
		if entry.Type()&fs.ModeSymlink != 0 {
			return nil, ErrMigration
		}
		file, err := root.Open(path.Join(dir, entry.Name()))
		if err != nil {
			return nil, ErrMigration
		}
		data, err := io.ReadAll(io.LimitReader(file, maxMigrationBytes+1))
		closeErr := file.Close()
		if err != nil || closeErr != nil || len(data) > maxMigrationBytes {
			return nil, ErrMigration
		}
		statements, err := TranslateMigration(string(data))
		if err != nil {
			return nil, err
		}
		scripts = append(scripts, migration{entry.Name(), statements, fmt.Sprintf("%x", sha256.Sum256(data))})
	}
	return scripts, nil
}

// Migrate applies the directory in lexical order, with each file and its ledger row in one transaction.
func (p *Pool) Migrate(ctx context.Context, root fs.FS, dir string) error {
	return p.MigrateNamespace(ctx, root, dir, "")
}

// MigrateNamespace shares the TypeScript ledger key format across independent migration directories.
func (p *Pool) MigrateNamespace(ctx context.Context, root fs.FS, dir, namespace string) error {
	if namespace != "" && (len(namespace) > 255 || !fs.ValidPath(namespace) || namespace == "." || strings.ContainsAny(namespace, "\\\x00")) {
		return ErrMigration
	}
	scripts, err := migrationFiles(root, dir)
	if err != nil {
		return err
	}
	if len(scripts) == 0 {
		return nil
	}
	if err := p.prepareMigrationLedger(ctx); err != nil {
		return err
	}
	for _, item := range scripts {
		key := item.name
		if namespace != "" {
			key = namespace + "/" + key
		}
		err := p.WithinTransaction(ctx, func(ctx context.Context, tx database.Transaction) error {
			recorded, err := tx.Query(ctx, `SELECT signature FROM _molecule_migrations WHERE "file"=$1`, key)
			if err != nil {
				return err
			}
			if len(recorded.Values) != 0 {
				// Published TypeScript records the filename without a digest.
				if len(recorded.Values[0]) != 1 || recorded.Values[0][0] != nil && recorded.Values[0][0] != item.signature {
					return ErrDrift
				}
				return nil
			}
			if strings.TrimSpace(item.statements) != "" {
				if _, err := tx.Exec(ctx, item.statements); err != nil {
					return err
				}
			}
			_, err = tx.Exec(ctx, `INSERT INTO _molecule_migrations ("file", namespace, signature) VALUES ($1,$2,$3)`, key, namespace, item.signature)
			return err
		})
		if err != nil {
			return fmt.Errorf("duckdb: migration %q: %w", item.name, err)
		}
	}
	return nil
}

func (p *Pool) prepareMigrationLedger(ctx context.Context) error {
	return p.WithinTransaction(ctx, func(ctx context.Context, tx database.Transaction) error {
		if _, err := tx.Exec(ctx, migrationLedgerSQL); err != nil {
			return err
		}
		inspector, ok := tx.(database.SchemaInspector)
		if !ok {
			return ErrMigration
		}
		columns, err := inspector.TableColumns(ctx, "_molecule_migrations")
		if err != nil {
			return err
		}
		if slices.Contains(columns, "name") && !slices.Contains(columns, "file") {
			if len(columns) != 2 || !slices.Contains(columns, "signature") {
				return ErrMigration
			}
			// Rebuild in one transaction. DuckDB cannot add the applied_at constraint
			// in the same transaction that backfills a new column in place.
			for _, statement := range []string{
				`ALTER TABLE _molecule_migrations RENAME TO _molecule_migrations_go_previous`,
				migrationLedgerSQL,
				`INSERT INTO _molecule_migrations ("file", signature) SELECT "name", signature FROM _molecule_migrations_go_previous`,
				`DROP TABLE _molecule_migrations_go_previous`,
			} {
				if _, err := tx.Exec(ctx, statement); err != nil {
					return err
				}
			}
			return nil
		}
		if !slices.Contains(columns, "signature") {
			_, err = tx.Exec(ctx, `ALTER TABLE _molecule_migrations ADD COLUMN signature VARCHAR`)
		}
		return err
	})
}
