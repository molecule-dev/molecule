// Package pi runs Pi code edits in an egress-verified sandbox.
package pi

import (
	"context"
	_ "embed"
	"encoding/json"
	"maps"
	"regexp"
	"slices"
	"strings"

	"github.com/molecule-dev/molecule/go/core/agentrun"
	"github.com/molecule-dev/molecule/go/internal/agentruntime"
)

const DefaultPackage = "@earendil-works/pi-coding-agent@1.0.0"
const DefaultModel = "claude-sonnet-5-5"

// RuntimeAllowedHosts returns the baseline outbound hosts Pi needs to clone and install
// (deliberately omitting pi.dev; the resolved model provider host is added per run).
func RuntimeAllowedHosts() []string {
	return []string{
		"github.com",
		"api.github.com",
		"codeload.github.com",
		"objects.githubusercontent.com",
		"registry.npmjs.org",
	}
}

//go:embed model-data.json
var catalog []byte

type SandboxConfig = agentruntime.Config

type Access struct {
	KeyEnv string `json:"keyEnv"`
	Host   string `json:"host"`
}

// ResolvedModel describes a Pi model resolved to provider, model ID, qualified name, and access metadata.
type ResolvedModel struct {
	Provider  string
	Model     string
	Qualified string
	Access    Access
}

type Config struct {
	SandboxConfig
	CLIPackage          string
	DefaultModel        string
	ModelMap            map[string]string
	Providers           map[string]Access
	Tools               []string
	ApproveProjectFiles bool
}

type Provider struct {
	config    Config
	models    map[string]string
	providers map[string]Access
}

var _ agentrun.Provider = (*Provider)(nil)
var npmPackage = regexp.MustCompile(`^@earendil-works/pi-coding-agent@[0-9]+\.[0-9]+\.[0-9]+$`)
var modelName = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._:/+-]{0,127}$`)
var providerName = regexp.MustCompile(`^[a-z0-9][a-z0-9-]{0,39}$`)
var environmentName = regexp.MustCompile(`^[A-Z][A-Z0-9_]{0,63}$`)
var thinkingSuffix = regexp.MustCompile(`:(off|minimal|low|medium|high|xhigh|max)$`)

func New(config Config) (*Provider, error) {
	if config.CLIPackage == "" {
		config.CLIPackage = DefaultPackage
	}
	if config.DefaultModel == "" {
		config.DefaultModel = DefaultModel
	}
	if !agentruntime.ValidConfig(config.SandboxConfig) || !npmPackage.MatchString(config.CLIPackage) || len(config.ModelMap) > 128 || len(config.Providers) > 32 {
		return nil, agentrun.ErrSpec
	}
	if len(config.Tools) == 0 {
		config.Tools = []string{"read", "edit", "write"}
	}
	for _, name := range config.Tools {
		if !slices.Contains([]string{"read", "bash", "edit", "write", "grep", "find", "ls"}, name) {
			return nil, agentrun.ErrSpec
		}
	}
	var defaultCatalog struct {
		Models    map[string]string `json:"models"`
		Providers map[string]Access `json:"providers"`
	}
	if json.Unmarshal(catalog, &defaultCatalog) != nil || len(defaultCatalog.Models) == 0 || len(defaultCatalog.Providers) == 0 {
		return nil, agentrun.ErrNoProvider
	}
	config.Tools = slices.Clone(config.Tools)
	config.ApprovedHosts = slices.Clone(config.ApprovedHosts)
	for name, access := range config.Providers {
		key := access.KeyEnv
		if !providerName.MatchString(name) || !environmentName.MatchString(key) || key == "GITHUB_TOKEN" ||
			(!strings.HasSuffix(key, "_API_KEY") && !strings.HasSuffix(key, "_TOKEN")) || !slices.Contains(config.ApprovedHosts, access.Host) {
			return nil, agentrun.ErrSpec
		}
	}
	maps.Copy(defaultCatalog.Providers, config.Providers)
	maps.Copy(defaultCatalog.Models, config.ModelMap)
	provider := &Provider{config: config, models: defaultCatalog.Models, providers: defaultCatalog.Providers}
	if _, _, err := provider.resolve(config.DefaultModel); err != nil {
		return nil, err
	}
	return provider, nil
}

func (*Provider) Name() string { return "pi" }

// DefaultModelMap returns a copy of the built-in catalog-id to qualified Pi model map.
func DefaultModelMap() map[string]string {
	var data struct {
		Models map[string]string `json:"models"`
	}
	if json.Unmarshal(catalog, &data) != nil {
		return map[string]string{}
	}
	return maps.Clone(data.Models)
}

// DefaultProviders returns a copy of the built-in Pi provider credential & host table.
func DefaultProviders() map[string]Access {
	var data struct {
		Providers map[string]Access `json:"providers"`
	}
	if json.Unmarshal(catalog, &data) != nil {
		return map[string]Access{}
	}
	return maps.Clone(data.Providers)
}

// ResolveModel resolves a catalog id or fully qualified Pi id ("provider/model[:thinking]").
func ResolveModel(input string, modelMap map[string]string, providers map[string]Access) (ResolvedModel, error) {
	qualified := modelMap[input]
	if qualified == "" {
		qualified = input
	}
	provider, model, ok := strings.Cut(qualified, "/")
	access, exists := providers[provider]
	if !ok || !exists || !modelName.MatchString(model) || strings.HasSuffix(model, "/") || strings.Contains(model, "//") {
		return ResolvedModel{}, agentrun.ErrSpec
	}
	return ResolvedModel{
		Provider:  provider,
		Model:     model,
		Qualified: qualified,
		Access:    access,
	}, nil
}

func (p *Provider) resolve(input string) (string, Access, error) {
	resolved, err := ResolveModel(input, p.models, p.providers)
	if err != nil {
		return "", Access{}, err
	}
	return resolved.Qualified, resolved.Access, nil
}

func (p *Provider) Run(ctx context.Context, spec agentrun.Spec, options agentrun.Options) (agentrun.Artifact, error) {
	model := spec.Model
	if model == "" {
		model = p.config.DefaultModel
	}
	qualified, access, err := p.resolve(model)
	if err != nil {
		return agentrun.Artifact{ExitStatus: agentrun.Failed}, err
	}
	key := options.Env[access.KeyEnv]
	if !agentruntime.ValidCredential(key) {
		return agentrun.Artifact{ExitStatus: agentrun.Failed}, agentrun.ErrNoProvider
	}
	env := map[string]string{access.KeyEnv: key, "PI_OFFLINE": "1", "PI_SKIP_VERSION_CHECK": "1", "PI_TELEMETRY": "0"}
	approveFlag := "--no-approve"
	if p.config.ApproveProjectFiles {
		approveFlag = "--approve"
	}
	args := []string{"--mode", "json", "--no-session", "--offline", approveFlag, "--model", qualified, "--tools", strings.Join(p.config.Tools, ",")}
	expectedModel := thinkingSuffix.ReplaceAllString(qualified, "")
	return agentruntime.Execute(ctx, p.config.SandboxConfig, spec, options, agentruntime.Prepared{Package: p.config.CLIPackage, Binary: "pi", Args: args,
		ModelHost: access.Host, ModelEnv: env, ConfigDirEnv: "PI_CODING_AGENT_DIR", InstallNode: true, IgnoreScripts: true,
		Parse: func(stdout string) agentruntime.Summary { return summarize(stdout, expectedModel) }})
}
