// Package claudecode runs Claude Code edits in an egress-verified sandbox.
package claudecode

import (
	"context"
	"encoding/json"
	"maps"
	"net/url"
	"regexp"
	"slices"
	"strings"

	"github.com/molecule-dev/molecule/go/core/agentrun"
	"github.com/molecule-dev/molecule/go/internal/agentruntime"
)

const DefaultPackage = "@anthropic-ai/claude-code@2.1.289"
const DefaultModel = "claude-sonnet-5-5"

// RuntimeAllowedHosts returns the baseline outbound hosts Claude Code needs to run.
func RuntimeAllowedHosts() []string {
	return []string{
		"api.anthropic.com",
		"github.com",
		"api.github.com",
		"codeload.github.com",
		"objects.githubusercontent.com",
		"registry.npmjs.org",
	}
}

type SandboxConfig = agentruntime.Config

type Config struct {
	SandboxConfig
	CLIPackage   string
	DefaultModel string
}

type Provider struct{ config Config }

var _ agentrun.Provider = (*Provider)(nil)
var npmPackage = regexp.MustCompile(`^@anthropic-ai/claude-code@[0-9]+\.[0-9]+\.[0-9]+$`)
var modelName = regexp.MustCompile(`^claude-[a-z0-9][a-z0-9.-]{0,96}$`)

func New(config Config) (*Provider, error) {
	if config.CLIPackage == "" {
		config.CLIPackage = DefaultPackage
	}
	if config.DefaultModel == "" {
		config.DefaultModel = DefaultModel
	}
	if !agentruntime.ValidConfig(config.SandboxConfig) || !npmPackage.MatchString(config.CLIPackage) || !modelName.MatchString(config.DefaultModel) {
		return nil, agentrun.ErrSpec
	}
	config.ApprovedHosts = slices.Clone(config.ApprovedHosts)
	return &Provider{config: config}, nil
}

func (*Provider) Name() string { return "claude-code" }

func (p *Provider) Run(ctx context.Context, spec agentrun.Spec, options agentrun.Options) (agentrun.Artifact, error) {
	model := spec.Model
	if model == "" {
		model = p.config.DefaultModel
	}
	if !modelName.MatchString(model) {
		return agentrun.Artifact{ExitStatus: agentrun.Failed}, agentrun.ErrSpec
	}
	modelHost := "api.anthropic.com"
	environment := map[string]string{"DISABLE_TELEMETRY": "1", "DISABLE_NONESSENTIAL_TRAFFIC": "1"}
	if base := strings.TrimSpace(options.Env["ANTHROPIC_BASE_URL"]); base != "" {
		parsed, err := url.Parse(base)
		if err != nil || parsed.Scheme != "https" || parsed.User != nil || parsed.Hostname() == "" || strings.ContainsAny(base, "\x00\r\n\t ") {
			return agentrun.Artifact{ExitStatus: agentrun.Failed}, agentrun.ErrSpec
		}
		host := strings.ToLower(parsed.Hostname())
		if !agentruntime.IsPublicHost(host) || (host != "api.anthropic.com" && !slices.Contains(p.config.ApprovedHosts, host)) {
			return agentrun.Artifact{ExitStatus: agentrun.Failed}, agentrun.ErrSpec
		}
		modelHost = host
		environment["ANTHROPIC_BASE_URL"] = base
	}
	credential := false
	for _, name := range []string{"ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN"} {
		if token := options.Env[name]; token != "" {
			if !agentruntime.ValidCredential(token) {
				return agentrun.Artifact{ExitStatus: agentrun.Failed}, agentrun.ErrSpec
			}
			environment[name], credential = token, true
		}
	}
	if !credential {
		return agentrun.Artifact{ExitStatus: agentrun.Failed}, agentrun.ErrNoProvider
	}
	args := []string{"-p", "--output-format", "json", "--model", model, "--permission-mode", "acceptEdits", "--tools", "Read,Edit,Write,Glob,Grep",
		"--strict-mcp-config", "--mcp-config", `{"mcpServers":{}}`, "--setting-sources", "user"}
	return agentruntime.Execute(ctx, p.config.SandboxConfig, spec, options, agentruntime.Prepared{Package: p.config.CLIPackage, Binary: "claude", Args: args,
		ModelHost: modelHost, ModelEnv: environment, ConfigDirEnv: "CLAUDE_CONFIG_DIR", Parse: summarize})
}

type reportedUsage struct {
	Input    int64 `json:"inputTokens"`
	Output   int64 `json:"outputTokens"`
	Read     int64 `json:"cacheReadInputTokens"`
	Creation int64 `json:"cacheCreationInputTokens"`
}

func summarize(stdout string) agentruntime.Summary {
	var response struct {
		Error   bool                     `json:"is_error"`
		Type    string                   `json:"type"`
		Result  *string                  `json:"result"`
		Models  map[string]reportedUsage `json:"modelUsage"`
		Overall struct {
			Input    int64 `json:"input_tokens"`
			Output   int64 `json:"output_tokens"`
			Read     int64 `json:"cache_read_input_tokens"`
			Creation int64 `json:"cache_creation_input_tokens"`
		} `json:"usage"`
	}
	if len(stdout) > 2<<20 {
		return agentruntime.Summary{}
	}
	for offset := 0; offset < len(stdout); {
		start := strings.IndexByte(stdout[offset:], '{')
		if start < 0 {
			return agentruntime.Summary{}
		}
		offset += start
		if json.Unmarshal([]byte(stdout[offset:]), &response) == nil && (response.Type == "result" || response.Result != nil) {
			result := agentruntime.Summary{Complete: !response.Error}
			if response.Result != nil {
				result.Text = *response.Result
			}
			for _, key := range slices.Sorted(maps.Keys(response.Models)) {
				usage := response.Models[key]
				if normalized := normalizeUsage(usage.Input, usage.Output, usage.Read, usage.Creation); normalized != nil {
					result.Usage = normalized
					return result
				}
			}
			result.Usage = normalizeUsage(response.Overall.Input, response.Overall.Output, response.Overall.Read, response.Overall.Creation)
			return result
		}
		// Progress output is one line per event. Never interpret inner JSON
		// objects from a malformed result as completed execution.
		next := strings.IndexByte(stdout[offset:], '\n')
		if next < 0 {
			break
		}
		offset += next + 1
	}
	return agentruntime.Summary{}
}

func normalizeUsage(input, output, read, creation int64) *agentrun.Usage {
	if input < 0 || output < 0 || read < 0 || creation < 0 || input == 0 && output == 0 {
		return nil
	}
	return &agentrun.Usage{InputTokens: input, OutputTokens: output, CacheReadTokens: read, CacheCreationTokens: creation}
}
