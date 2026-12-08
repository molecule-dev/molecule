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
	"strings"

	"github.com/molecule-dev/molecule/go/bonds/database/internal/sqlcode"
	"github.com/molecule-dev/molecule/go/bonds/database/internal/transaction"
	"github.com/molecule-dev/molecule/go/core/database"
)

const maxMigrationBytes = 16 << 20

var (
	ErrMigration   = errors.New("duckdb: could not read or record a migration")
	ErrUnsupported = errors.New("duckdb: migration uses an unsupported SQL feature")
	ErrDrift       = errors.New("duckdb: an applied migration has changed")
	foreignAction  = regexp.MustCompile(`(?i)\bON\s+(DELETE|UPDATE)\s+(CASCADE|SET\s+(NULL|DEFAULT))\b`)
	partialIndex   = regexp.MustCompile(`(?i)\bCREATE\s+(UNIQUE\s+)?INDEX\b[^;]*\bWHERE\b`)
	jsonbType      = regexp.MustCompile(`(?i)\bjsonb\b`)
)

// TranslateMigration checks constraints whose semantics cannot safely be dropped.
func TranslateMigration(input string) (string, error) {
	if err := transaction.CheckSQL(input); err != nil {
		return "", err
	}
	var visible, output strings.Builder
	for span := range sqlcode.Spans(input) {
		if span.Code {
			visible.WriteString(span.Text)
			output.WriteString(jsonbType.ReplaceAllString(span.Text, "json"))
		} else {
			visible.WriteByte(' ')
			output.WriteString(span.Text)
		}
	}
	switch sql := visible.String(); {
	case foreignAction.MatchString(sql):
		return "", fmt.Errorf("%w: cascading and automatic foreign-key actions", ErrUnsupported)
	case partialIndex.MatchString(sql):
		return "", fmt.Errorf("%w: partial indexes", ErrUnsupported)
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
	scripts, err := migrationFiles(root, dir)
	if err != nil {
		return err
	}
	if _, err := p.Exec(ctx, `CREATE TABLE IF NOT EXISTS _molecule_migrations (name VARCHAR PRIMARY KEY, signature VARCHAR NOT NULL)`); err != nil {
		return err
	}
	for _, item := range scripts {
		err := p.WithinTransaction(ctx, func(ctx context.Context, tx database.Transaction) error {
			recorded, err := tx.Query(ctx, `SELECT signature FROM _molecule_migrations WHERE name=$1`, item.name)
			if err != nil {
				return err
			}
			if len(recorded.Values) != 0 {
				if len(recorded.Values[0]) != 1 || recorded.Values[0][0] != item.signature {
					return ErrDrift
				}
				return nil
			}
			if strings.TrimSpace(item.statements) != "" {
				if _, err := tx.Exec(ctx, item.statements); err != nil {
					return err
				}
			}
			_, err = tx.Exec(ctx, `INSERT INTO _molecule_migrations (name, signature) VALUES ($1,$2)`, item.name, item.signature)
			return err
		})
		if err != nil {
			return fmt.Errorf("duckdb: migration %q: %w", item.name, err)
		}
	}
	return nil
}
