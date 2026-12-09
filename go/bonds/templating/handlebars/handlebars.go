// Package handlebars provides in-process Handlebars-compatible templates.
package handlebars

import (
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"maps"
	"regexp"
	"slices"
	"strings"
	"sync"

	"github.com/mailgun/raymond/v2"
	"github.com/mailgun/raymond/v2/ast"
	"github.com/mailgun/raymond/v2/parser"
	"github.com/molecule-dev/molecule/go/core/templating"
)

type Config struct {
	Escape   *bool
	Helpers  map[string]templating.Helper
	Partials map[string]string
}

type Provider struct {
	noEscape bool
	mu       sync.RWMutex
	helpers  map[string]templating.Helper
	partials map[string]partial
}

type template struct {
	value   *raymond.Template
	imports []string
	dynamic bool
}

type partial struct {
	escaped *template
	raw     *template
}

type compiled struct {
	owner *Provider
	value *template
}

var _ templating.Provider = (*Provider)(nil)

var ErrTemplate = errors.New("handlebars: invalid template or missing partial")
var ErrRender = errors.New("handlebars: template could not be rendered")

var namePattern = regexp.MustCompile(`^[A-Za-z_][A-Za-z0-9_./-]{0,127}$`)

func New(config Config) (*Provider, error) {
	p := &Provider{noEscape: config.Escape != nil && !*config.Escape,
		helpers: make(map[string]templating.Helper), partials: make(map[string]partial)}
	for name, helper := range config.Helpers {
		if err := p.RegisterHelper(name, helper); err != nil {
			return nil, err
		}
	}
	for name, source := range config.Partials {
		if err := p.RegisterPartial(name, source); err != nil {
			return nil, err
		}
	}
	return p, nil
}

func (*Provider) Name() string { return "handlebars" }

func (p *Provider) Render(ctx context.Context, source string, data map[string]any, options templating.RenderOptions) (string, error) {
	if err := ctx.Err(); err != nil {
		return "", err
	}
	escape := !p.noEscape
	if options.Escape != nil {
		escape = *options.Escape
	}
	root, err := parse(source, escape)
	if err != nil {
		return "", err
	}
	return p.render(ctx, root, data, options, escape)
}

func (p *Provider) Compile(ctx context.Context, source string) (templating.Compiled, error) {
	if err := ctx.Err(); err != nil {
		return templating.Compiled{}, err
	}
	root, err := parse(source, !p.noEscape)
	if err != nil {
		return templating.Compiled{}, err
	}
	return templating.Compiled{ID: "hbs-" + strings.ToLower(rand.Text()), Source: source, Runtime: compiled{p, root}}, nil
}

func (p *Provider) RenderCompiled(ctx context.Context, input templating.Compiled, data map[string]any) (string, error) {
	value, ok := input.Runtime.(compiled)
	if !ok || value.owner != p {
		return "", ErrTemplate
	}
	return p.render(ctx, value.value, data, templating.RenderOptions{}, !p.noEscape)
}

func (p *Provider) RegisterHelper(name string, helper templating.Helper) error {
	if !namePattern.MatchString(name) || helper == nil {
		return ErrTemplate
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.helpers == nil {
		p.helpers = make(map[string]templating.Helper)
	}
	p.helpers[name] = helper
	return nil
}

func (p *Provider) RegisterPartial(name, source string) error {
	if !namePattern.MatchString(name) {
		return ErrTemplate
	}
	escaped, err := parse(source, true)
	if err != nil {
		return err
	}
	raw, err := parse(source, false)
	if err != nil {
		return err
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.partials == nil {
		p.partials = make(map[string]partial)
	}
	p.partials[name] = partial{escaped, raw}
	return nil
}

func (p *Provider) render(ctx context.Context, root *template, data map[string]any, options templating.RenderOptions, escape bool) (string, error) {
	if err := ctx.Err(); err != nil {
		return "", err
	}
	p.mu.RLock()
	helperValues := make(map[string]templating.Helper, len(p.helpers)+len(options.Helpers))
	maps.Copy(helperValues, p.helpers)
	partialValues := make(map[string]*template, len(p.partials)+len(options.Partials))
	for name, value := range p.partials {
		if escape {
			partialValues[name] = value.escaped
		} else {
			partialValues[name] = value.raw
		}
	}
	p.mu.RUnlock()
	for name, helper := range options.Helpers {
		if !namePattern.MatchString(name) || helper == nil {
			return "", ErrTemplate
		}
		helperValues[name] = helper
	}
	for name, source := range options.Partials {
		if !namePattern.MatchString(name) {
			return "", ErrTemplate
		}
		value, err := parse(source, escape)
		if err != nil {
			return "", err
		}
		partialValues[name] = value
	}
	dependencies, err := usedPartials(root, partialValues)
	if err != nil {
		return "", err
	}
	value, err := normalizeData(data)
	if err != nil {
		return "", err
	}
	engine := root.value.Clone()
	for name, helper := range helperValues {
		engine.RegisterHelper(name, func(arguments ...any) string {
			if ctx.Err() != nil {
				return ""
			}
			for i, argument := range arguments {
				if list, ok := argument.([]any); ok && list == nil {
					arguments[i] = nil
				}
			}
			return helper(arguments...)
		})
	}
	for name, value := range dependencies {
		engine.RegisterPartialTemplate(name, value.value)
	}
	output, err := engine.Exec(value)
	if ctx.Err() != nil {
		return "", ctx.Err()
	}
	if err != nil || len(output) > 4<<20 {
		return "", ErrRender
	}
	return output, nil
}

func normalizeData(data map[string]any) (map[string]any, error) {
	encoded, err := json.Marshal(data)
	if err != nil || len(encoded) > 1<<20 {
		return nil, ErrRender
	}
	var plain map[string]any
	if err := json.Unmarshal(encoded, &plain); err != nil {
		return nil, ErrRender
	}
	return plain, nil
}

func parse(source string, escape bool) (*template, error) {
	if len(source) > 256<<10 {
		return nil, ErrTemplate
	}
	program, err := parser.Parse(source)
	if err != nil {
		return nil, ErrTemplate
	}
	var imports []string
	var unescaped []int
	var dynamic bool
	if !describe(program, &imports, &unescaped, &dynamic, 0) {
		return nil, ErrTemplate
	}
	if !escape && len(unescaped) > 0 {
		var withAmps strings.Builder
		start := 0
		for _, at := range unescaped {
			position := at + 2
			if position >= len(source) || at < start || source[at:position] != "{{" {
				return nil, ErrTemplate
			}
			if source[position] == '~' {
				position++
			}
			withAmps.WriteString(source[start:position])
			withAmps.WriteByte('&')
			start = position
		}
		withAmps.WriteString(source[start:])
		source = withAmps.String()
	}
	parsed, err := raymond.Parse(source)
	if err != nil {
		return nil, ErrTemplate
	}
	return &template{value: parsed, imports: imports, dynamic: dynamic}, nil
}

func describe(program *ast.Program, imports *[]string, unescaped *[]int, dynamic *bool, depth int) bool {
	if program == nil {
		return true
	}
	if depth > 32 {
		return false
	}
	for _, raw := range program.Body {
		switch node := raw.(type) {
		case *ast.PartialStatement:
			if _, ok := node.Name.(*ast.SubExpression); ok {
				*dynamic = true
				continue
			}
			name, ok := ast.HelperNameStr(node.Name)
			if !ok || !namePattern.MatchString(name) {
				return false
			}
			*imports = append(*imports, name)
		case *ast.BlockStatement:
			if !describe(node.Program, imports, unescaped, dynamic, depth+1) || !describe(node.Inverse, imports, unescaped, dynamic, depth+1) {
				return false
			}
		case *ast.MustacheStatement:
			if !node.Unescaped {
				*unescaped = append(*unescaped, node.Loc.Pos)
			}
		}
	}
	return true
}

func usedPartials(root *template, available map[string]*template) (map[string]*template, error) {
	used := make(map[string]*template)
	var visit func(*template, int) error
	visit = func(root *template, depth int) error {
		if depth > 32 {
			return ErrTemplate
		}
		names := root.imports
		if root.dynamic {
			// A render-time selector may choose any of this render's registered
			// partials. Check every possible dependency before evaluating it.
			if len(available) > 256 {
				return ErrTemplate
			}
			names = slices.Concat(names, slices.Sorted(maps.Keys(available)))
		}
		for _, name := range names {
			if value, exists := used[name]; exists {
				if value == nil {
					return ErrTemplate
				}
				continue
			}
			dependency := available[name]
			if dependency == nil {
				return ErrTemplate
			}
			used[name] = nil
			if err := visit(dependency, depth+1); err != nil {
				return err
			}
			used[name] = dependency
		}
		return nil
	}
	return used, visit(root, 0)
}
