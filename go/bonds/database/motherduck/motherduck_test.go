package motherduck

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"testing"

	"github.com/molecule-dev/molecule/go/bonds/database/duckdb"
)

func TestMotherDuckJSONDoesNotExposeConnectionCredentials(t *testing.T) {
	const fixture = "go-motherduck-private-fixture"
	const url = "md:go-fixture?session_name=" + fixture
	for _, config := range []any{
		Config{ConnectionString: url, Token: fixture, Settings: map[string]string{"session_name": fixture}},
		duckdb.MotherDuckConfig{ConnectionString: url, Token: fixture, Settings: map[string]string{"session_name": fixture}},
	} {
		body, err := json.Marshal(config)
		if err != nil || strings.Contains(string(body), fixture) || strings.Contains(fmt.Sprintf("%+v %#v", config, config), fixture) {
			t.Fatal("a MotherDuck configuration did not safely format")
		}
	}
}

func TestMotherDuckSettingsAndMissingToken(t *testing.T) {
	const fallback = "go-fallback-fixture"
	const preferred = "go-preferred-fixture"
	t.Setenv("MOTHERDUCK_DATABASE", "")
	t.Setenv(DefaultTokenEnv, "")
	t.Setenv("motherduck_token", "")
	if _, err := Open(t.Context(), Config{}); !errors.Is(err, duckdb.ErrConfig) {
		t.Fatalf("missing MotherDuck API key was not blocked locally: %v", err)
	}
	t.Setenv("motherduck_token", fallback)
	p, err := resolve(Config{})
	if err != nil || p.Token != fallback || p.ConnectionString != DefaultConnectionString {
		t.Fatalf("MotherDuck defaults did not use the driver's documented environment alias: %v", err)
	}
	t.Setenv("MOTHERDUCK_DATABASE", "md:go-fixture-database")
	t.Setenv("GO_MOTHERDUCK_FIXTURE", preferred)
	p, err = resolve(Config{TokenEnv: "GO_MOTHERDUCK_FIXTURE"})
	if err != nil || p.Token != preferred || p.ConnectionString != "md:go-fixture-database" ||
		strings.Contains(fmt.Sprintf("%#v", p), preferred) {
		t.Fatalf("MotherDuck configuration precedence or redaction failed: %v", err)
	}
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	if _, err := Open(ctx, Config{}); !errors.Is(err, context.Canceled) {
		t.Fatalf("canceled open reached the MotherDuck extension: %v", err)
	}
}
