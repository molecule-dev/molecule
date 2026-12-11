// Package agentruntime runs a bounded repository edit in an isolated guest.
package agentruntime

import (
	"context"
	"encoding/base64"
	"errors"
	"maps"
	"net"
	"net/url"
	"regexp"
	"slices"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/molecule-dev/molecule/go/core/agentrun"
	"github.com/molecule-dev/molecule/go/core/codesandbox"
	"github.com/molecule-dev/molecule/go/infrastructure/bond"
)

var errNetwork = errors.New("agent run: sandbox restrictions could not be verified")
var errCleanup = errors.New("agent run: sandbox cleanup failed")
var repoPath = regexp.MustCompile(`^/[a-zA-Z0-9_.-]{1,100}/[a-zA-Z0-9_.-]{1,100}$`)
var hostSyntax = regexp.MustCompile(`^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$`)
var gitToken = regexp.MustCompile(`^(?:ghp|gho|ghu|ghs|github_pat)_[a-zA-Z0-9_]{20,255}$`)
var executable = regexp.MustCompile(`^/(?:[a-zA-Z0-9_.+-]+/)*[a-zA-Z0-9_.+-]+$`)
var workspacePath = regexp.MustCompile(`^/tmp/go-agent\.[a-zA-Z0-9]{10}$`)

// Config may bind an explicit sandbox provider or use the application's registry.
type Config struct {
	Sandbox       codesandbox.Provider
	Registry      *bond.Registry
	Timeout       time.Duration
	SetupSlack    time.Duration
	CLIPath       string
	ApprovedHosts []string
}

// Prepared contains only fixed CLI arguments and the selected inference credential.
type Prepared struct {
	Package       string
	Binary        string
	Args          []string
	ModelHost     string
	ModelEnv      map[string]string `json:"-"`
	ConfigDirEnv  string
	InstallNode   bool
	IgnoreScripts bool
	Parse         func(string) Summary
}

type Summary struct {
	Complete  bool
	Cancelled bool
	Usage     *agentrun.Usage
	Text      string
	Lines     []string
}

func (Prepared) String() string     { return "Prepared agent runtime" }
func (p Prepared) GoString() string { return p.String() }

func (summary Summary) String() string   { return "Agent result summary" }
func (summary Summary) GoString() string { return summary.String() }

func ValidConfig(config Config) bool {
	if config.Timeout < 0 || config.Timeout > 30*time.Minute || config.SetupSlack < 0 || config.SetupSlack > 15*time.Minute || len(config.ApprovedHosts) > 32 {
		return false
	}
	if config.CLIPath != "" && (!executable.MatchString(config.CLIPath) || pathTraversal(config.CLIPath)) {
		return false
	}
	for _, host := range config.ApprovedHosts {
		if !publicHost(host) || host == "example.com" {
			return false
		}
	}
	return true
}

// IsPublicHost reports whether host is a valid non-local DNS hostname.
func IsPublicHost(host string) bool {
	return publicHost(host)
}

func pathTraversal(path string) bool {
	return slices.Contains(strings.Split(path, "/"), "..") || slices.Contains(strings.Split(path, "/"), ".")
}

func publicHost(host string) bool {
	return len(host) <= 253 && hostSyntax.MatchString(host) && net.ParseIP(host) == nil &&
		!strings.HasSuffix(host, ".local") && !strings.HasSuffix(host, ".internal")
}

func Validate(spec agentrun.Spec, options agentrun.Options) error {
	if err := spec.Validate(); err != nil {
		return err
	}
	remote, _ := url.Parse(spec.RepoURL)
	if remote.Host != "github.com" || !repoPath.MatchString(remote.Path) || pathTraversal(remote.Path) || len(spec.Instructions) > 256<<10 || len(spec.AllowedHosts) > 32 {
		return agentrun.ErrSpec
	}
	if len(options.Env) > 64 {
		return agentrun.ErrSpec
	}
	for _, value := range options.Env {
		if len(value) > 16<<10 {
			return agentrun.ErrSpec
		}
	}
	if token := options.Env["GITHUB_TOKEN"]; token != "" && !gitToken.MatchString(token) {
		return agentrun.ErrSpec
	}
	return nil
}

func ValidCredential(value string) bool {
	return len(value) >= 8 && len(value) <= 16<<10 && !strings.ContainsAny(value, "\x00\r\n\t ")
}

func Execute(ctx context.Context, config Config, spec agentrun.Spec, options agentrun.Options, cli Prepared) (artifact agentrun.Artifact, failure error) {
	started := time.Now()
	artifact.ExitStatus = agentrun.Failed
	defer func() { artifact.ComputeMs = time.Since(started).Milliseconds() }()
	if err := Validate(spec, options); err != nil {
		return artifact, err
	}
	timeout, err := spec.Timeout(config.Timeout)
	if err != nil || timeout > 30*time.Minute {
		return artifact, agentrun.ErrSpec
	}
	work, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	defer func() {
		err := work.Err()
		if errors.Is(err, context.DeadlineExceeded) {
			artifact.ExitStatus = agentrun.TimedOut
		} else if errors.Is(err, context.Canceled) {
			artifact.ExitStatus = agentrun.Cancelled
		}
		if err != nil {
			artifact.Patch = ""
			if failure == nil {
				failure = err
			}
		}
	}()
	if err := work.Err(); err != nil {
		return artifact, err
	}
	allow, err := hosts(config, spec, cli)
	if err != nil {
		return artifact, err
	}
	provider := config.Sandbox
	if provider == nil {
		provider, err = codesandbox.RequireProvider(config.Registry, "")
		if err != nil {
			return artifact, err
		}
	}
	slack := config.SetupSlack
	if slack == 0 {
		slack = time.Minute
	}
	project := "go-agent-" + uuid.NewString()[:18]
	handle, err := provider.Create(work, codesandbox.Create{ProjectID: project, Lifetime: timeout + slack, Labels: map[string]string{"molecule.agent-run": "1"}})
	if err != nil || handle == nil || handle.ID() == "" {
		return artifact, errors.New("agent run: sandbox creation failed")
	}
	artifact.SandboxID = handle.ID()
	defer func() {
		cleanup, cancel := context.WithTimeout(context.WithoutCancel(ctx), 30*time.Second)
		defer cancel()
		if err := provider.Destroy(cleanup, handle.ID()); err != nil {
			artifact.ExitStatus = agentrun.Failed
			failure = errors.Join(failure, errCleanup)
		}
	}()
	private, ok := handle.(codesandbox.RestrictedNetwork)
	if !ok || private.RestrictNetwork(work, allow) != nil {
		return artifact, errNetwork
	}
	for _, host := range allow {
		if err := private.VerifyNetwork(work, host); err != nil {
			return artifact, errNetwork
		}
	}
	redact := redactor(options.Env)
	log := func(text string) {
		text = redact(text)
		if len(text) > 1500 {
			text = strings.ToValidUTF8(text[:1500], "")
		}
		if len(artifact.Logs)+len(text) < 16<<10 {
			artifact.Logs += text + "\n"
		}
		if options.OnLog != nil {
			finished := make(chan struct{})
			go func() {
				defer close(finished)
				defer func() { _ = recover() }()
				options.OnLog(text)
			}()
			select {
			case <-finished:
			case <-work.Done():
			}
		}
	}
	log("Verified sandbox network policy.")
	guestWorkspace, err := checkedExec(work, handle, "mktemp -d /tmp/go-agent.XXXXXXXXXX", codesandbox.ExecOptions{Timeout: 20 * time.Second})
	workspace := strings.TrimSpace(guestWorkspace.Stdout)
	if err != nil || !workspacePath.MatchString(workspace) {
		return artifact, errors.New("agent run: could not allocate a private workspace")
	}
	repository := workspace + "/repo"
	if err := clone(work, handle, spec, options.Env["GITHUB_TOKEN"], workspace, repository); err != nil {
		return artifact, err
	}
	configuration := workspace + "/.go-agent-config"
	if _, err := checkedExec(work, handle, "mkdir -p -- "+quote(configuration), codesandbox.ExecOptions{Timeout: 20 * time.Second}); err != nil {
		return artifact, errors.New("agent run: could not create private CLI settings")
	}
	binary := config.CLIPath
	node := ""
	if binary == "" {
		tools := workspace + "/.go-agent-tools"
		install := "npm install --prefix " + quote(tools) + " --registry https://registry.npmjs.org --no-audit --no-fund --save-exact "
		if cli.IgnoreScripts {
			install += "--ignore-scripts "
		}
		install += quote(cli.Package)
		if cli.InstallNode {
			node, err = installNode(work, handle, workspace)
			if err != nil {
				return artifact, err
			}
			install = "PATH=" + quote(workspace+"/.go-node/bin") + `:"$PATH" ` + install
		}
		if _, err := checkedExec(work, handle, install, codesandbox.ExecOptions{Timeout: 3 * time.Minute}); err != nil {
			return artifact, errors.New("agent run: pinned CLI installation failed")
		}
		binary = tools + "/node_modules/.bin/" + cli.Binary
	}
	promptPath := workspace + "/go-agent-instructions.md"
	if err := handle.WriteFile(work, promptPath, []byte(spec.Instructions)); err != nil {
		return artifact, errors.New("agent run: could not stage task instructions")
	}
	if private.RestrictNetwork(work, []string{cli.ModelHost}) != nil || private.VerifyNetwork(work, cli.ModelHost) != nil {
		return artifact, errNetwork
	}
	command := make([]string, 0, len(cli.Args)+2)
	if node != "" {
		command = append(command, quote(node))
	}
	command = append(command, quote(binary))
	for _, argument := range cli.Args {
		command = append(command, quote(argument))
	}
	remaining := min(timeout, remainingTime(work))
	if remaining < time.Second {
		artifact.ExitStatus = agentrun.TimedOut
		return artifact, context.DeadlineExceeded
	}
	environment := make(map[string]string, len(cli.ModelEnv)+1)
	maps.Copy(environment, cli.ModelEnv)
	environment[cli.ConfigDirEnv] = configuration
	result, err := handle.Exec(work, strings.Join(command, " ")+" < "+quote(promptPath), codesandbox.ExecOptions{
		Directory: repository, Timeout: remaining, Environment: environment,
	})
	if err != nil {
		return artifact, errors.New("agent run: CLI execution failed")
	}
	summary := cli.Parse(result.Stdout)
	artifact.Usage = summary.Usage
	for _, line := range summary.Lines {
		if line != "" {
			log(line)
		}
	}
	if summary.Text != "" {
		log(summary.Text)
	}
	if summary.Cancelled {
		artifact.ExitStatus = agentrun.Cancelled
		return artifact, context.Canceled
	}
	if result.ExitCode != 0 || !summary.Complete {
		return artifact, errors.New("agent run: CLI did not complete the edit")
	}
	patch, err := checkedExec(work, handle, "git -c core.hooksPath=/dev/null add --intent-to-add -- . && git --no-pager diff --no-ext-diff --no-textconv --binary HEAD -- .",
		codesandbox.ExecOptions{Directory: repository, Timeout: 20 * time.Second})
	if err != nil {
		return artifact, errors.New("agent run: patch collection failed")
	}
	if len(patch.Stdout) > 2<<20 || redact(patch.Stdout) != patch.Stdout {
		return artifact, errors.New("agent run: patch could not pass export checks")
	}
	artifact.Patch = patch.Stdout
	artifact.ExitStatus = agentrun.Completed
	return artifact, nil
}

func hosts(config Config, spec agentrun.Spec, cli Prepared) ([]string, error) {
	base := []string{"github.com", "api.github.com", "codeload.github.com", "objects.githubusercontent.com", cli.ModelHost}
	if config.CLIPath == "" {
		base = append(base, "registry.npmjs.org")
		if cli.InstallNode {
			base = append(base, "nodejs.org")
		}
	}
	for _, additional := range spec.AllowedHosts {
		if !slices.Contains(config.ApprovedHosts, additional) && !slices.Contains(base, additional) {
			return nil, agentrun.ErrSpec
		}
		base = append(base, additional)
	}
	slices.Sort(base)
	return slices.Compact(base), nil
}

func clone(ctx context.Context, handle codesandbox.Sandbox, spec agentrun.Spec, token, workspace, repository string) (failure error) {
	environment := map[string]string{"GIT_TERMINAL_PROMPT": "0", "GIT_CONFIG_NOSYSTEM": "1", "GIT_CONFIG_GLOBAL": "/dev/null"}
	if token != "" {
		askpassPath := workspace + "/.go-agent-askpass"
		const askpass = "#!/bin/sh\ncase \"$1\" in *Username*) printf '%s\\n' x-access-token;; *) printf '%s\\n' \"$GITHUB_TOKEN\";; esac\n"
		if err := handle.WriteFile(ctx, askpassPath, []byte(askpass)); err != nil {
			return errors.New("agent run: Git credential helper setup failed")
		}
		defer func() {
			cleanup, cancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
			defer cancel()
			if err := handle.DeleteFile(cleanup, askpassPath); err != nil {
				failure = errors.Join(failure, errors.New("agent run: Git credential helper cleanup failed"))
			}
		}()
		if _, err := checkedExec(ctx, handle, "chmod 0700 -- "+quote(askpassPath), codesandbox.ExecOptions{Timeout: 5 * time.Second}); err != nil {
			return errors.New("agent run: Git credential helper permissions failed")
		}
		environment["GIT_ASKPASS"], environment["GITHUB_TOKEN"] = askpassPath, token
	}
	command := "git -c core.hooksPath=/dev/null -c protocol.file.allow=never clone --depth 1 --no-recurse-submodules"
	if spec.BaseBranch != "" {
		command += " --branch " + quote(spec.BaseBranch)
	}
	command += " -- " + quote(spec.RepoURL) + " " + quote(repository)
	if _, err := checkedExec(ctx, handle, command, codesandbox.ExecOptions{Timeout: 2 * time.Minute, Environment: environment}); err != nil {
		return errors.New("agent run: repository clone failed")
	}
	return nil
}

func checkedExec(ctx context.Context, handle codesandbox.Sandbox, command string, options codesandbox.ExecOptions) (codesandbox.ExecResult, error) {
	result, err := handle.Exec(ctx, command, options)
	if err != nil || result.ExitCode != 0 {
		return codesandbox.ExecResult{}, errors.New("agent run: sandbox command failed")
	}
	return result, nil
}

func quote(text string) string { return "'" + strings.ReplaceAll(text, "'", "'\"'\"'") + "'" }

func remainingTime(ctx context.Context) time.Duration {
	deadline, _ := ctx.Deadline()
	return time.Until(deadline)
}

var genericSecretPatterns = []*regexp.Regexp{
	regexp.MustCompile(`-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----`),
	regexp.MustCompile(`\b(?:ghp|gho|ghu|ghs|github_pat)_[A-Za-z0-9_]{20,255}\b`),
	regexp.MustCompile(`\bsk-ant-[A-Za-z0-9_-]{16,}\b`),
	regexp.MustCompile(`\bsk-(?:proj-|svcacct-|live-|test-)?[A-Za-z0-9_-]{20,}\b`),
	regexp.MustCompile(`\bAKIA[0-9A-Z]{16}\b`),
	regexp.MustCompile(`(?i)(x-access-token:)[^\s@'"]+`),
	regexp.MustCompile(`(?i)(\bBearer\s+)[A-Za-z0-9._~+/=-]{16,}`),
}

func redactor(secrets map[string]string) func(string) string {
	values := make([]string, 0, 4*len(secrets))
	for _, value := range secrets {
		if len(value) >= 6 {
			values = append(values, value, url.QueryEscape(value), base64.StdEncoding.EncodeToString([]byte(value)), base64.RawURLEncoding.EncodeToString([]byte(value)))
		}
	}
	slices.SortFunc(values, func(a, b string) int { return len(b) - len(a) })
	pairs := make([]string, 0, 2*len(values))
	for _, value := range values {
		pairs = append(pairs, value, "[REDACTED]")
	}
	replacer := strings.NewReplacer(pairs...)
	return func(input string) string {
		out := replacer.Replace(input)
		for _, re := range genericSecretPatterns {
			if re.NumSubexp() > 0 {
				out = re.ReplaceAllString(out, "${1}[REDACTED]")
			} else {
				out = re.ReplaceAllString(out, "[REDACTED]")
			}
		}
		return out
	}
}
