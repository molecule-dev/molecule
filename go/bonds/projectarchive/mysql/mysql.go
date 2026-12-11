// Package mysql captures and restores declared MySQL project schemas.
package mysql

import (
	"strings"

	"github.com/molecule-dev/molecule/go/bonds/projectarchive/dumptool"
	"github.com/molecule-dev/molecule/go/bonds/projectarchive/internal/relational"
	"github.com/molecule-dev/molecule/go/core/projectarchive"
)

const Kind = "mysql"

type Config = relational.Config

func New(config Config) (projectarchive.ExternalStateProvider, error) {
	return relational.New(config, relational.Definition{Kind: Kind, Suffix: ".sql", Parse: parse, Dump: dump, Restore: restore})
}

func parse(raw string) (relational.Connection, error) {
	conn, err := relational.Parse(raw, "3306", "mysql")
	if err != nil {
		return conn, err
	}
	switch strings.ToLower(conn.Query.Get("tls")) {
	case "", "false", "true", "skip-verify", "preferred":
		return conn, nil
	default:
		return relational.Connection{}, projectarchive.ErrInput
	}
}

func invocation(program string, conn relational.Connection) dumptool.Invocation {
	args := []string{"--no-defaults", "--protocol=TCP", "--host=" + conn.Host, "--port=" + conn.Port, "--user=" + conn.User}
	var environment []string
	switch strings.ToLower(conn.Query.Get("tls")) {
	case "false":
		args = append(args, "--ssl-mode=DISABLED")
	case "true":
		args = append(args, "--ssl-mode=VERIFY_IDENTITY")
	case "skip-verify":
		args = append(args, "--ssl-mode=REQUIRED")
	case "preferred":
		args = append(args, "--ssl-mode=PREFERRED")
	}
	if conn.Password != "" {
		environment = append(environment, "MYSQL_PWD="+conn.Password)
	}
	return dumptool.Invocation{Program: program, Args: args, Environment: environment}
}

func dump(conn relational.Connection) dumptool.Invocation {
	command := invocation("mysqldump", conn)
	command.Args = append(command.Args, "--single-transaction", "--routines", "--triggers", "--events", "--no-tablespaces", "--set-gtid-purged=OFF", "--", conn.Database)
	return command
}

func restore(conn relational.Connection) dumptool.Invocation {
	command := invocation("mysql", conn)
	command.Args = append(command.Args, "--binary-mode=1", "--local-infile=0", "--", conn.Database)
	return command
}
