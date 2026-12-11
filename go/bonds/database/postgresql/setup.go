package postgresql

import (
	"context"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/molecule-dev/molecule/go/bonds/database/internal/transaction"
	"github.com/molecule-dev/molecule/go/core/database"
)

// SetupValues supplies replacements for the molecule-database, molecule-user,
// and molecule-password placeholders in trusted bootstrap scripts.
// Values must use the quoting conventions of the scripts that receive them.
type SetupValues struct {
	Database string `json:"-"`
	User     string `json:"-"`
	Password string `json:"-"`
}

func (SetupValues) String() string     { return "PostgreSQL setup values" }
func (v SetupValues) GoString() string { return v.String() }

// SetupValuesFromEnvironment reads the optional PostgreSQL bootstrap replacements.
func SetupValuesFromEnvironment() SetupValues {
	return SetupValues{Database: os.Getenv("PGDATABASE"), User: os.Getenv("PGUSER"), Password: os.Getenv("PGPASSWORD")}
}

// Setup applies trusted SQL files from __setup__ directories in path order.
// It attempts all files and reports every failure. Use RunMigrations for versioned schema changes.
func (p *Pool) Setup(ctx context.Context, files fs.FS, root string, values SetupValues) (result error) {
	if transaction.PoolInContext(ctx, p) {
		return database.ErrTransactionContext
	}
	if files == nil {
		return errors.New("postgresql: setup filesystem is required")
	}
	if root == "" {
		root = "."
	}
	var sources []string
	if err := fs.WalkDir(files, root, func(name string, info fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if info.IsDir() && name != root && (strings.HasPrefix(info.Name(), ".") || info.Name() == "node_modules") {
			return fs.SkipDir
		}
		if info.Type().IsRegular() && path.Base(path.Dir(name)) == "__setup__" && path.Ext(name) == ".sql" {
			sources = append(sources, name)
		}
		return ctx.Err()
	}); err != nil {
		return err
	}
	if len(sources) == 0 {
		return nil
	}
	borrowed, err := p.pool.Acquire(ctx)
	if err != nil {
		p.record("connect", err)
		return &connectionFailure{cause: err}
	}
	// Bootstrap SQL can change session settings. Close the session instead of returning it to the app pool.
	conn := borrowed.Hijack()
	defer func() {
		closeCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
		defer cancel()
		if err := conn.Close(closeCtx); err != nil {
			p.record("close", err)
			if result == nil {
				result = errors.New("postgresql: could not close the setup session")
			}
		}
	}()
	var failures []error
	for _, source := range sources {
		if err := ctx.Err(); err != nil {
			return errors.Join(append(failures, err)...)
		}
		statement, err := fs.ReadFile(files, source)
		if err == nil {
			_, err = conn.Exec(ctx, values.apply(string(statement)), pgx.QueryExecModeSimpleProtocol)
			p.record("setup", err)
		}
		if err != nil {
			failures = append(failures, &setupFileError{path: source, cause: err})
		}
	}
	return errors.Join(failures...)
}

func (v SetupValues) apply(sql string) string {
	var replacements []string
	if v.Database != "" {
		replacements = append(replacements, "molecule-database", v.Database)
	}
	if v.User != "" {
		replacements = append(replacements, "molecule-user", v.User)
	}
	if v.Password != "" {
		replacements = append(replacements, "molecule-password", v.Password)
	}
	return strings.NewReplacer(replacements...).Replace(sql)
}

type setupFileError struct {
	path  string
	cause error
}

func (e *setupFileError) Error() string {
	return fmt.Sprintf("postgresql: setup file %q failed", e.path)
}
func (e *setupFileError) Unwrap() error { return e.cause }
