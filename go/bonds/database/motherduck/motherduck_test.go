package motherduck

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	"github.com/molecule-dev/molecule/go/bonds/database/duckdb"
	"github.com/molecule-dev/molecule/go/core/secrets"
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
	var missing *secrets.ConfigError
	if _, err := Open(t.Context(), Config{}); !errors.Is(err, duckdb.ErrConfig) || !errors.As(err, &missing) ||
		missing.StatusCode() != 503 || missing.ErrorKey() != "config.notConfigured" {
		t.Fatalf("missing MotherDuck API key was not blocked locally: %v", err)
	}
	t.Run("published_provider", func(t *testing.T) {
		fixture := os.Getenv("MOLECULE_TEST_MOTHERDUCK_NODE_DIR")
		if fixture == "" {
			t.Skip("requires the published TypeScript MotherDuck provider")
		}
		if !filepath.IsAbs(fixture) {
			t.Fatal("configure an absolute path for the published MotherDuck provider")
		}
		definitions, err := json.Marshal(SecretDefinitions())
		if err != nil {
			t.Fatal(err)
		}
		command := exec.CommandContext(t.Context(), "node", "--input-type=module", "--eval", publishedMotherDuckConfiguration)
		command.Dir = fixture
		command.Env = []string{"PATH=" + os.Getenv("PATH"), "GO_MOTHERDUCK_DEFINITIONS=" + string(definitions),
			"GO_MOTHERDUCK_CONFIGURATION_ERROR=" + missing.Error()}
		if err := command.Run(); err != nil {
			t.Fatal("the published MotherDuck provider returned different settings or missing-credential behavior")
		}
	})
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

const publishedMotherDuckConfiguration = `
import assert from 'node:assert/strict';
import {createPool,databaseMotherduckSecretDefinitions} from '@molecule/api-database-motherduck';
assert.deepEqual(databaseMotherduckSecretDefinitions,JSON.parse(process.env.GO_MOTHERDUCK_DEFINITIONS));
const pool=createPool();
try {
  await assert.rejects(pool.query('SELECT 1'), error => error.statusCode === 503 &&
    error.errorKey === 'config.notConfigured' && error.message === process.env.GO_MOTHERDUCK_CONFIGURATION_ERROR);
} finally {
  await pool.end();
}
`
