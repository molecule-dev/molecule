// Package mjml renders responsive HTML using the application's locally installed MJML compiler.
package mjml

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"sync/atomic"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/templating/handlebars"
	"github.com/molecule-dev/molecule/go/core/templating"
)

type ValidationLevel string

const (
	Strict ValidationLevel = "strict"
	Soft   ValidationLevel = "soft"
	Skip   ValidationLevel = "skip"
)

type Config struct {
	ValidationLevel ValidationLevel
	Minify          bool
	Beautify        bool
	FilePath        string
	NodePath        string
	ModuleDirectory string
	Timeout         time.Duration
	Helpers         map[string]templating.Helper
	Partials        map[string]string
}

type Provider struct {
	config  Config
	content *handlebars.Provider
}

type compiled struct {
	owner *Provider
	input templating.Compiled
}

var _ templating.Provider = (*Provider)(nil)

var ErrRender = errors.New("mjml: the local compiler could not render the template")
var compiledIDs atomic.Uint64

func New(config Config) (*Provider, error) {
	if config.ValidationLevel == "" {
		config.ValidationLevel = Soft
	}
	if config.ValidationLevel != Strict && config.ValidationLevel != Soft && config.ValidationLevel != Skip {
		return nil, errors.New("mjml: invalid validation level")
	}
	if config.Timeout == 0 {
		config.Timeout = 20 * time.Second
	}
	if config.Timeout < 0 {
		return nil, errors.New("mjml: invalid compiler timeout")
	}
	if config.NodePath == "" {
		config.NodePath = "node"
	}
	node, err := exec.LookPath(config.NodePath)
	if err != nil {
		return nil, errors.New("mjml: the Node.js executable is unavailable")
	}
	config.NodePath = node
	if config.ModuleDirectory != "" {
		config.ModuleDirectory, err = filepath.Abs(config.ModuleDirectory)
		if err != nil {
			return nil, errors.New("mjml: invalid compiler module directory")
		}
	}
	if config.FilePath != "" {
		config.FilePath, err = scopedIncludePath(config.FilePath)
		if err != nil {
			return nil, err
		}
	}
	content, err := handlebars.New(handlebars.Config{Helpers: config.Helpers, Partials: config.Partials})
	if err != nil {
		return nil, err
	}
	return &Provider{config: config, content: content}, nil
}

func scopedIncludePath(name string) (string, error) {
	invalid := errors.New("mjml: provide a file or directory in a dedicated include root")
	absolute, err := filepath.Abs(name)
	if err != nil {
		return "", invalid
	}
	resolved, err := filepath.EvalSymlinks(absolute)
	if err != nil {
		return "", invalid
	}
	info, err := os.Stat(resolved)
	if err != nil || !info.IsDir() && !info.Mode().IsRegular() {
		return "", invalid
	}
	root := resolved
	if !info.IsDir() {
		root = filepath.Dir(resolved)
	}
	if filepath.Dir(root) == root {
		return "", invalid
	}
	return resolved, nil
}

func (*Provider) Name() string { return "mjml" }

func (p *Provider) Render(ctx context.Context, source string, data map[string]any, options templating.RenderOptions) (string, error) {
	if p == nil || p.content == nil {
		return "", ErrRender
	}
	interpolated, err := p.content.Render(ctx, source, data, options)
	if err != nil {
		return "", err
	}
	return p.renderHTML(ctx, interpolated, p.config.ValidationLevel)
}

func (p *Provider) Compile(ctx context.Context, source string) (templating.Compiled, error) {
	if p == nil || p.content == nil {
		return templating.Compiled{}, ErrRender
	}
	input, err := p.content.Compile(ctx, source)
	if err != nil {
		return templating.Compiled{}, err
	}
	return templating.Compiled{ID: "mjml-" + strconv.FormatUint(compiledIDs.Add(1), 10), Source: source, Runtime: compiled{p, input}}, nil
}

func (p *Provider) RenderCompiled(ctx context.Context, value templating.Compiled, data map[string]any) (string, error) {
	input, ok := value.Runtime.(compiled)
	if !ok || input.owner != p || p == nil || p.content == nil {
		return "", ErrRender
	}
	interpolated, err := p.content.RenderCompiled(ctx, input.input, data)
	if err != nil {
		return "", err
	}
	level := p.config.ValidationLevel
	if level == Strict {
		level = Soft
	}
	return p.renderHTML(ctx, interpolated, level)
}

func (p *Provider) RegisterHelper(name string, helper templating.Helper) error {
	if p == nil || p.content == nil {
		return ErrRender
	}
	return p.content.RegisterHelper(name, helper)
}

func (p *Provider) RegisterPartial(name, source string) error {
	if p == nil || p.content == nil {
		return ErrRender
	}
	return p.content.RegisterPartial(name, source)
}

const compiler = `
const { readFileSync } = require('node:fs');
async function main() {
  const { markup, ...options } = JSON.parse(readFileSync(0, 'utf8'));
  const compiler = require('mjml');
  const render = compiler.default || compiler;
  const result = await render(markup, { ...options, ignoreIncludes: !options.filePath, useMjmlConfigOptions: false });
  if (typeof result.html !== 'string' || (options.validationLevel === 'strict' && result.errors.length)) {
    process.exitCode = 1;
    return;
  }
  process.stdout.write(result.html);
}
main().catch(() => { process.exitCode = 1; });
`

func (p *Provider) renderHTML(ctx context.Context, markup string, level ValidationLevel) (string, error) {
	ctx, cancel := context.WithTimeout(ctx, p.config.Timeout)
	defer cancel()
	input, err := json.Marshal(struct {
		Markup          string          `json:"markup"`
		ValidationLevel ValidationLevel `json:"validationLevel"`
		Minify          bool            `json:"minify"`
		Beautify        bool            `json:"beautify"`
		FilePath        string          `json:"filePath,omitempty"`
	}{markup, level, p.config.Minify, p.config.Beautify, p.config.FilePath})
	if err != nil {
		return "", ErrRender
	}
	command := exec.CommandContext(ctx, p.config.NodePath, "-e", compiler)
	command.Dir = p.config.ModuleDirectory
	command.Env = []string{"PATH=" + os.Getenv("PATH"), "SystemRoot=" + os.Getenv("SystemRoot")}
	command.Stdin = bytes.NewReader(input)
	command.WaitDelay = time.Second
	var output limitedOutput
	command.Stdout = &output
	err = command.Run()
	if ctx.Err() != nil {
		return "", ctx.Err()
	}
	if err != nil || output.buffer.Len() == 0 {
		return "", ErrRender
	}
	return output.buffer.String(), nil
}

type limitedOutput struct{ buffer bytes.Buffer }

func (value *limitedOutput) Write(chunk []byte) (int, error) {
	if value.buffer.Len()+len(chunk) > 16<<20 {
		return 0, ErrRender
	}
	return value.buffer.Write(chunk)
}
