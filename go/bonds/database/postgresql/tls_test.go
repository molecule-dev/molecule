package postgresql

import "testing"

func TestConnectionUsesVerifiedRemoteTLSByDefault(t *testing.T) {
	for _, name := range []string{"PGSSLROOTCERT", "PGSSLMODE", "PGSERVICE", "DATABASE_SSL_REJECT_UNAUTHORIZED"} {
		t.Setenv(name, "")
	}
	for _, connection := range []string{
		"postgres://go-user@go-database.example.invalid/go-db?application_name=localhost",
		"postgres://go-user@localhost/go-db?host=go-database.example.invalid",
		"host=go-database.example.invalid user=go-user dbname=go-db application_name='go sslmode=disable'",
		"host=go-database.example.invalid user=go-user dbname=go-db application_name=go-tail\\",
	} {
		config, err := connectionConfig(connection)
		if err != nil {
			t.Fatal("could not parse an isolated remote PostgreSQL configuration")
		}
		tls := config.ConnConfig.TLSConfig
		if tls == nil || tls.InsecureSkipVerify || tls.ServerName != "go-database.example.invalid" || len(config.ConnConfig.Fallbacks) != 0 || IsLocalURL(connection) {
			t.Fatal("remote database did not require a verified certificate for the resolved hostname")
		}
	}
	for _, connection := range []string{
		"postgres://go-user@127.0.0.1/go-db",
		"postgres://go-user@[::1]/go-db",
		"postgresql:///go-db?host=/tmp",
		"host=localhost user=go-user dbname=go-db",
	} {
		config, err := connectionConfig(connection)
		if err != nil || config.ConnConfig.TLSConfig != nil || !IsLocalURL(connection) {
			t.Fatal("local database did not preserve its compatible connection mode")
		}
	}
}

func TestConnectionHonorsExplicitTLSSettings(t *testing.T) {
	t.Setenv("PGSSLROOTCERT", "")
	t.Setenv("PGSSLMODE", "")
	t.Setenv("DATABASE_SSL_REJECT_UNAUTHORIZED", "")
	plain := "postgres://go-user@go-database.example.invalid/go-db?sslmode=disable"
	config, err := connectionConfig(plain)
	if err != nil || config.ConnConfig.TLSConfig != nil || !IsLocalURL(plain) {
		t.Fatal("explicit plaintext connection settings were lost")
	}
	config, err = connectionConfig("postgres://go-user@go-database.example.invalid/go-db?sslmode=no-verify")
	if err != nil || config.ConnConfig.TLSConfig == nil || !config.ConnConfig.TLSConfig.InsecureSkipVerify || len(config.ConnConfig.Fallbacks) != 0 {
		t.Fatal("explicit no-verification mode did not still require a TLS connection")
	}
	t.Setenv("DATABASE_SSL_REJECT_UNAUTHORIZED", "false")
	config, err = connectionConfig("postgres://go-user@go-database.example.invalid/go-db?sslmode=verify-full")
	if err != nil || config.ConnConfig.TLSConfig == nil || config.ConnConfig.TLSConfig.InsecureSkipVerify {
		t.Fatal("an explicit verified TLS setting was overridden by the environment")
	}
}
