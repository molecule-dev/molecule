// Package postgresql captures and restores declared PostgreSQL project databases.
package postgresql

import (
	"slices"

	"github.com/molecule-dev/molecule/go/bonds/projectarchive/dumptool"
	"github.com/molecule-dev/molecule/go/bonds/projectarchive/internal/relational"
	"github.com/molecule-dev/molecule/go/core/projectarchive"
)

const Kind = "postgresql"

type Config = relational.Config

func New(config Config) (projectarchive.ExternalStateProvider, error) {
	return relational.New(config, relational.Definition{Kind: Kind, Suffix: ".dump", Parse: parse, Dump: dump, Restore: restore})
}

func parse(raw string) (relational.Connection, error) {
	conn, err := relational.Parse(raw, "5432", "postgres", "postgresql")
	if err != nil {
		return conn, err
	}
	if ssl := conn.Query.Get("sslmode"); ssl != "" && !slices.Contains([]string{"disable", "allow", "prefer", "require", "verify-ca", "verify-full"}, ssl) {
		return relational.Connection{}, projectarchive.ErrInput
	}
	return conn, nil
}

func environment(conn relational.Connection) []string {
	result := []string{"PGHOST=" + conn.Host, "PGPORT=" + conn.Port, "PGUSER=" + conn.User, "PGDATABASE=" + conn.Database, "PGPASSFILE=/dev/null"}
	if conn.Password != "" {
		result = append(result, "PGPASSWORD="+conn.Password)
	}
	if ssl := conn.Query.Get("sslmode"); ssl != "" {
		result = append(result, "PGSSLMODE="+ssl)
	}
	return result
}

func dump(conn relational.Connection) dumptool.Invocation {
	return dumptool.Invocation{Program: "pg_dump", Environment: environment(conn),
		Args: []string{"--no-password", "--format=custom", "--no-owner", "--no-privileges", "--", conn.Database}}
}

func restore(conn relational.Connection) dumptool.Invocation {
	return dumptool.Invocation{Program: "pg_restore", Environment: environment(conn),
		Args: []string{"--no-password", "--single-transaction", "--exit-on-error", "--clean", "--if-exists", "--no-owner", "--no-privileges", "--dbname", conn.Database}}
}
