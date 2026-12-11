package secrets_test

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"testing"

	"github.com/molecule-dev/molecule/go/core/logger"
	"github.com/molecule-dev/molecule/go/core/secrets"
	"github.com/molecule-dev/molecule/go/infrastructure/bond"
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
	var absent *secrets.Service
	err = absent.NotConfigured(binding, "Go fixture delivery")
	if !errors.As(err, &config) || config.StatusCode() != 503 || config.ErrorKey() != "config.notConfigured" || !strings.Contains(config.Error(), binding) {
		t.Fatal("an uninitialized provider lost its missing-configuration diagnostic")
	}
}

type secretProvider struct {
	values map[string]string
	err    error
}

func (*secretProvider) Name() string { return "go-secret-fixture" }

func (p *secretProvider) Available(context.Context) bool { return p.err == nil }

func (p *secretProvider) Get(_ context.Context, key string) (string, bool, error) {
	value, found := p.values[key]
	return value, found, p.err
}

func (p *secretProvider) GetMany(_ context.Context, keys []string) (map[string]string, error) {
	result := make(map[string]string, len(keys))
	for _, key := range keys {
		if value, found := p.values[key]; found {
			result[key] = value
		}
	}
	return result, p.err
}

type reportLogger func(logger.Level, []logger.Field)

func (fn reportLogger) Log(_ context.Context, level logger.Level, _ string, fields ...logger.Field) {
	fn(level, fields)
}

func TestReportUsesEnvironmentWithoutExposingCredentials(t *testing.T) {
	const missing, fallback, override, empty = "GO_MISSING_CONFIG", "GO_FALLBACK_CONFIG", "GO_OVERRIDE_CONFIG", "GO_EMPTY_CONFIG"
	t.Setenv(missing, "")
	t.Setenv(fallback, "go-environment-fixture")
	t.Setenv(override, "go-unused-environment-fixture")
	t.Setenv(empty, "go-unused-environment-fixture")
	registry := new(bond.Registry)
	service := secrets.NewWithCommonDefinitions(registry)
	optional := false
	if err := service.Register(secrets.Definition{Key: missing}, secrets.Definition{Key: fallback}, secrets.Definition{Key: override},
		secrets.Definition{Key: empty, Required: &optional}); err != nil {
		t.Fatal(err)
	}
	if common := service.Definitions([]string{"PORT", "APP_URL"}); len(common) != 2 || common[0].Default == nil || *common[0].Default != "3000" ||
		common[1].Required == nil || *common[1].Required {
		t.Fatal("common definitions did not preserve defaults and optionality")
	}
	provider := &secretProvider{values: map[string]string{override: "go-private-provider-fixture", empty: ""}}
	if err := bond.RegisterNamed(registry, secrets.Category, "go-not-default", provider); err != nil || secrets.HasProvider(registry) {
		t.Fatal("named provider unexpectedly became the secret default")
	}
	if err := secrets.SetProvider(registry, provider); err != nil || !secrets.HasProvider(registry) {
		t.Fatal("could not bind the secret provider")
	}
	var levels []logger.Level
	if err := bond.Register[logger.Logger](registry, logger.Category, reportLogger(func(level logger.Level, fields []logger.Field) {
		levels = append(levels, level)
		if strings.Contains(fmt.Sprint(fields), "fixture") {
			t.Error("report logger received a credential value")
		}
	})); err != nil {
		t.Fatal(err)
	}
	keys := []string{missing, fallback, override, empty}
	report, err := service.Report(t.Context(), keys)
	if err != nil || report.OK || len(report.MissingRequired) != 1 || len(report.MissingOptional) != 1 ||
		report.Entries[1].Status != "set" || report.Entries[2].Status != "set" || report.Entries[3].Status != "missing" {
		t.Fatal("report did not preserve provider values, omitted-key fallback and explicit empty settings")
	}
	if logged := service.LogReport(t.Context(), report); len(logged.Entries) != 4 || len(levels) != 3 || levels[0] != logger.Warn || levels[1] != logger.Info || levels[2] != logger.Info {
		t.Fatal("report did not emit missing required, optional and summary diagnostics")
	}
	if value, found, err := service.Get(t.Context(), fallback); err != nil || found || value != "" {
		t.Fatal("ordinary provider lookup unexpectedly bypassed the configured source")
	}
	provider.err = errors.New("synthetic provider transport failure")
	if report, err := service.Report(t.Context(), []string{fallback}); err != nil || !report.OK || report.Entries[0].Status != "set" {
		t.Fatal("report could not use the environment when its provider was temporarily unavailable")
	}
	provider.err = secrets.ErrDenied
	if _, err := service.Report(t.Context(), []string{fallback}); !errors.Is(err, secrets.ErrDenied) {
		t.Fatal("report treated an explicit provider denial as a transient error")
	}
}

type provisioner struct {
	name string
	keys []secrets.Definition
}

func (p *provisioner) Service() string                            { return p.name }
func (p *provisioner) DisplayName() string                        { return "Go fixture service" }
func (p *provisioner) Secrets() []secrets.Definition              { return p.keys }
func (p *provisioner) SetupInstructions() string                  { return "Configure a Go fixture." }
func (p *provisioner) IsConfigured(context.Context) (bool, error) { return true, nil }
func (p *provisioner) Validate(context.Context) (secrets.Health, error) {
	return secrets.Health{Service: p.name, Healthy: true}, nil
}
func (p *provisioner) Setup(_ context.Context, options secrets.ProvisionerOptions) (secrets.ProvisionerResult, error) {
	return secrets.ProvisionerResult{Success: options.Sandbox && options.NonInteractive, Secrets: map[string]string{"GO_PROVISIONED": "go-private-provisioning-fixture"}}, nil
}

func TestProvisionerRegistryStaysApplicationScoped(t *testing.T) {
	service := secrets.New(nil)
	const key = "GO_PROVISIONED"
	first := &provisioner{name: "go-first", keys: []secrets.Definition{{Key: key}}}
	second := &provisioner{name: "go-second", keys: []secrets.Definition{{Key: key}}}
	if service.RegisterProvisioner(first) != nil || service.RegisterProvisioner(second) != nil {
		t.Fatal("valid provisioners could not be registered")
	}
	first.keys[0].Key = "GO_CHANGED"
	if selected, found := service.ProvisionerForSecret(key); !found || selected != first {
		t.Fatal("secret discovery lost its registration order or retained mutable metadata")
	}
	if _, found := secrets.New(nil).Provisioner("go-first"); found {
		t.Fatal("provisioner registration leaked into another application's registry")
	}
	if err := service.RegisterProvisioner(&provisioner{name: "go-first", keys: []secrets.Definition{{Key: "invalid-key"}}}); !errors.Is(err, secrets.ErrInvalidName) {
		t.Fatal("malformed replacement was registered")
	}
	if listed := service.Provisioners(); len(listed) != 2 || listed[0] != first || listed[1] != second {
		t.Fatal("failed registration changed the ordered provisioner registry")
	}
	if result, err := first.Setup(t.Context(), secrets.ProvisionerOptions{Sandbox: true, NonInteractive: true}); err != nil || !result.Success {
		t.Fatal("provisioning contract did not pass its sandbox or non-interactive options")
	} else if serialized, _ := json.Marshal(result); strings.Contains(string(serialized), "go-private") || strings.Contains(fmt.Sprintf("%#v", result), "go-private") {
		t.Fatal("provisioned credential appeared in serialized results or logs")
	}
}
