package secrets_test

import (
	"encoding/json"
	"errors"
	"strings"
	"testing"

	"github.com/molecule-dev/molecule/go/core/secrets"
)

func TestSecretReports(t *testing.T) {
	service := secrets.New(nil)
	const binding = "GO_SECRET_REPORT_FIXTURE"
	t.Setenv(binding, "go-sensitive-fixture-value")
	optional := false
	defaultValue := "go-sensitive-default-value"
	definition := []secrets.Definition{
		{Key: binding, Pattern: `^go-`},
		{Key: "GO_REQUIRED_SECRET_REPORT_FIXTURE", Description: "Configure the example bond"},
		{Key: "GO_OPTIONAL_SECRET_REPORT_FIXTURE", Required: &optional, Default: &defaultValue},
	}
	if err := service.Register(definition...); err != nil {
		t.Fatal("valid definitions were rejected")
	}
	validation, err := service.Validate(t.Context(), definition)
	if err != nil || validation[0].Value != "***" || !validation[0].Valid || validation[1].Valid || !validation[2].Valid {
		t.Fatal("secret validation failed to mask a value or enforce required fields")
	}
	report, err := service.Report(t.Context(), nil)
	if err != nil || report.OK || len(report.Entries) != 3 || len(report.MissingRequired) != 1 || len(report.MissingOptional) != 0 || report.Entries[0].Status != "default" {
		t.Fatal("secret configuration report did not classify presence and defaults")
	}
	raw, _ := json.Marshal(report)
	if strings.Contains(string(raw), "go-sensitive") {
		t.Fatal("config report exposed a value")
	}
	_, err = service.GetRequired(t.Context(), definition[1].Key)
	var config *secrets.ConfigError
	if !errors.As(err, &config) || config.StatusCode() != 503 || config.ErrorKey() != "config.notConfigured" {
		t.Fatal("missing required configuration did not provide the stable error contract")
	}
}
