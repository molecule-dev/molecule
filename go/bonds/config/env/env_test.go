package env_test

import (
	"bytes"
	"encoding/json"
	"errors"
	"regexp"
	"testing"

	"github.com/molecule-dev/molecule/go/bonds/config/env"
	"github.com/molecule-dev/molecule/go/core/config"
	"github.com/molecule-dev/molecule/go/infrastructure/bond"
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

type lookupOnly map[string]string

func (p lookupOnly) Lookup(key string) (string, bool) {
	value, found := p[key]
	return value, found
}

func TestConfigurationRegistryAndProtectedValidation(t *testing.T) {
	var registry, isolated bond.Registry
	if config.HasProvider(nil) || config.HasProvider(&registry) {
		t.Fatal("empty registry reported a configuration provider")
	}
	if _, err := config.ValidateProvider(&registry, nil); !errors.Is(err, config.ErrUnbonded) {
		t.Fatalf("unconfigured validation returned the wrong error: %v", err)
	}
	if err := config.SetProvider(&registry, lookupOnly{"GO_SETTINGS_SCORE": "5"}); err != nil {
		t.Fatal(err)
	}
	if _, err := config.ValidateProvider(&registry, nil); !errors.Is(err, config.ErrValidationUnsupported) {
		t.Fatalf("missing provider validation capability was ignored: %v", err)
	}
	fixtureValue := "go-opaque-fixture-value"
	values := map[string]string{"GO_SETTINGS_SCORE": "5", "GO_SETTINGS_PRIVATE": fixtureValue}
	provider := env.NewScoped(values)
	if err := config.SetProvider(&registry, provider); err != nil || !config.HasProvider(&registry) || config.HasProvider(&isolated) {
		t.Fatalf("configured provider did not remain application-local: %v", err)
	}
	values["GO_SETTINGS_SCORE"] = "200"
	snapshot := provider.All()
	snapshot["GO_SETTINGS_SCORE"] = "250"
	if bonded, err := config.GetProvider(&registry); err != nil || config.GetNumber(bonded, "GO_SETTINGS_SCORE", 0) != 5 {
		t.Fatalf("external maps mutated the scoped configuration: %v", err)
	}
	minimum, maximum := 10.0, 4.0
	result, err := config.ValidateProvider(&registry, []config.Rule{
		{Key: "GO_SETTINGS_SCORE", Type: config.Number, Minimum: &minimum, Maximum: &maximum},
		{Key: "GO_SETTINGS_PRIVATE", Allowed: []string{}},
	})
	if err != nil || result.Valid || len(result.Errors) != 3 || len(result.Warnings) != 0 || result.Errors[2].Message != "config.error.invalidEnum" {
		t.Fatalf("validation lost a bound or explicit empty enumeration: %v", err)
	}
	serialized, err := json.Marshal(result)
	if err != nil || bytes.Contains(serialized, []byte(fixtureValue)) || !bytes.Contains(serialized, []byte(`"valid":false`)) {
		t.Fatal("configuration validation report leaked a value or lost its wire fields")
	}
}
