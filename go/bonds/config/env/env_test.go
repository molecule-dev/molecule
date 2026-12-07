package env_test

import (
	"errors"
	"regexp"
	"testing"

	"github.com/molecule-dev/molecule/go/bonds/config/env"
	"github.com/molecule-dev/molecule/go/core/config"
)

func TestEnvironmentConfig(t *testing.T) {
	provider := env.Provider{}
	t.Setenv("MOLECULE_GO_TEST_CONFIG_NUMBER", "0x20")
	t.Setenv("MOLECULE_GO_TEST_CONFIG_FLAG", "YES")
	t.Setenv("MOLECULE_GO_TEST_CONFIG_JSON", `{"ok":true}`)
	t.Setenv("MOLECULE_GO_TEST_CONFIG_EMPTY", "")
	if number := config.GetNumber(provider, "MOLECULE_GO_TEST_CONFIG_NUMBER", 1); number != 32 {
		t.Fatal("numeric conversion failed")
	}
	if !config.GetBoolean(provider, "MOLECULE_GO_TEST_CONFIG_FLAG", false) {
		t.Fatal("boolean conversion failed")
	}
	if object := config.GetJSON(provider, "MOLECULE_GO_TEST_CONFIG_JSON", map[string]bool{}); !object["ok"] {
		t.Fatal("JSON conversion failed")
	}
	if value, err := config.Required(provider, "MOLECULE_GO_TEST_CONFIG_EMPTY"); err != nil || value != "" {
		t.Fatal("empty environment binding treated as missing")
	}
	if snapshot := provider.All(); snapshot["MOLECULE_GO_TEST_CONFIG_FLAG"] != "YES" {
		t.Fatal("environment snapshot omitted configured keys")
	}
	if err := provider.Set("MOLECULE_GO_TEST_CONFIG_JSON", "bad-json"); err != nil {
		t.Fatal("environment override failed")
	}
	if err := provider.Set("invalid=key", "value"); !errors.Is(err, config.ErrInvalidKey) {
		t.Fatal("invalid environment key accepted")
	}
	minimum := 40.0
	probe := config.Validate(provider, []config.Rule{
		{Key: "MOLECULE_GO_TEST_CONFIG_NUMBER", Type: config.Number, Minimum: &minimum},
		{Key: "MOLECULE_GO_TEST_CONFIG_FLAG", Type: config.Boolean},
		{Key: "MOLECULE_GO_TEST_CONFIG_JSON", Type: config.JSON, Pattern: regexp.MustCompile(`^\{`)},
		{Key: "MOLECULE_GO_TEST_CONFIG_MISSING", Required: true},
	})
	if probe.Valid || len(probe.Errors) != 5 {
		t.Fatal("configuration schema mismatch was not reported")
	}
}
