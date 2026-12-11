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
	"strconv"
	"strings"
	"sync"

	"github.com/mailgun/raymond/v2"
	"github.com/mailgun/raymond/v2/ast"
	"github.com/mailgun/raymond/v2/lexer"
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
	partials map[string]*template
}

type template struct {
	source    string
	value     *raymond.Template
	imports   []string
	dynamic   bool
	zeroArgs  map[string]struct{}
	multiArgs map[string]struct{}
}

type compiled struct {
	owner *Provider
	value *template
}

var _ templating.Provider = (*Provider)(nil)

var ErrTemplate = errors.New("handlebars: invalid template or missing partial")
var ErrRender = errors.New("handlebars: template could not be rendered")

var namePattern = regexp.MustCompile(`^[A-Za-z_][A-Za-z0-9_./-]{0,127}$`)

const escapeHelper = "__molecule_hbs_escape"
const missingPartialHelper = "__molecule_hbs_missing_partial"
const selectPartialHelper = "__molecule_hbs_select_partial"
const partialContextHelper = "__molecule_hbs_partial_context"
const callZeroArgHelper = "__molecule_hbs_call0"

var escapeHTML = strings.NewReplacer("&", "&amp;", "<", "&lt;", ">", "&gt;", `"`, "&quot;", "'", "&#x27;", "`", "&#x60;", "=", "&#x3D;")

func validHelper(name string, helper templating.Helper) bool {
	return helper != nil && namePattern.MatchString(name) && name != escapeHelper && name != missingPartialHelper &&
		name != selectPartialHelper && name != partialContextHelper && name != callZeroArgHelper
}

func New(config Config) (*Provider, error) {
	p := &Provider{noEscape: config.Escape != nil && !*config.Escape,
		helpers: make(map[string]templating.Helper), partials: make(map[string]*template)}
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
	if p == nil {
		return "", ErrTemplate
	}
	if err := ctx.Err(); err != nil {
		return "", err
	}
	escape := !p.noEscape
	if options.Escape != nil {
		escape = *options.Escape
	}
	root, err := parse(source)
	if err != nil {
		return "", err
	}
	return p.render(ctx, root, data, options, escape)
}

func (p *Provider) Compile(ctx context.Context, source string) (templating.Compiled, error) {
	if p == nil {
		return templating.Compiled{}, ErrTemplate
	}
	if err := ctx.Err(); err != nil {
		return templating.Compiled{}, err
	}
	root, err := parse(source)
	if err != nil {
		return templating.Compiled{}, err
	}
	return templating.Compiled{ID: "hbs-" + strings.ToLower(rand.Text()), Source: source, Runtime: compiled{p, root}}, nil
}

func (p *Provider) RenderCompiled(ctx context.Context, input templating.Compiled, data map[string]any) (string, error) {
	value, ok := input.Runtime.(compiled)
	if p == nil || !ok || value.owner != p {
		return "", ErrTemplate
	}
	return p.render(ctx, value.value, data, templating.RenderOptions{}, !p.noEscape)
}

func (p *Provider) RegisterHelper(name string, helper templating.Helper) error {
	if p == nil || !validHelper(name, helper) {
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
	if p == nil || !namePattern.MatchString(name) {
		return ErrTemplate
	}
	value, err := parse(source)
	if err != nil {
		return err
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.partials == nil {
		p.partials = make(map[string]*template)
	}
	p.partials[name] = value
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
	maps.Copy(partialValues, p.partials)
	p.mu.RUnlock()
	for name, helper := range options.Helpers {
		if !validHelper(name, helper) {
			return "", ErrTemplate
		}
		helperValues[name] = helper
	}
	for name, source := range options.Partials {
		if !namePattern.MatchString(name) {
			return "", ErrTemplate
		}
		value, err := parse(source)
		if err != nil {
			return "", err
		}
		partialValues[name] = value
	}
	dependencies, unregistered, err := usedPartials(root, partialValues)
	if err != nil {
		return "", err
	}
	value, err := normalizeData(data)
	if err != nil {
		return "", err
	}
	zeroArgs, multiArgs := collectHelperArities(root, dependencies)
	mixed := mixedArityHelpers(zeroArgs, multiArgs, helperValues)
	rootTemplate := root.value
	if hasAnyKey(root.zeroArgs, mixed) {
		reparsed, err := parseWithZeroArgHelpers(root.source, mixed)
		if err != nil {
			return "", err
		}
		rootTemplate = reparsed.value
	}
	engine := rootTemplate.Clone()
	_, logZero := zeroArgs["log"]
	_, logMulti := multiArgs["log"]
	registerBuiltins(engine, helperValues, logZero && !logMulti)
	engine.RegisterHelper(escapeHelper, func(value any, unescaped bool) raymond.SafeString {
		text := interpolationText(value)
		if escape && !unescaped {
			text = escapeHTML.Replace(text)
		}
		return raymond.SafeString(text)
	})
	if len(mixed) != 0 {
		engine.RegisterHelper(callZeroArgHelper, func(name string, _ *raymond.Options) string {
			if helper := helperValues[name]; helper != nil {
				return callUserHelper(ctx, helper)
			}
			return ""
		})
	}
	for name, helper := range helperValues {
		_, zeroOnly := zeroArgs[name]
		_, hasMulti := multiArgs[name]
		if zeroOnly && !hasMulti {
			engine.RegisterHelper(name, func(*raymond.Options) string {
				return callUserHelper(ctx, helper)
			})
		} else {
			engine.RegisterHelper(name, func(arguments ...any) string {
				return callUserHelper(ctx, helper, arguments...)
			})
		}
	}
	for name, dep := range dependencies {
		partialTemplate := dep.value
		if hasAnyKey(dep.zeroArgs, mixed) {
			reparsed, err := parseWithZeroArgHelpers(dep.source, mixed)
			if err != nil {
				return "", err
			}
			partialTemplate = reparsed.value
		}
		engine.RegisterPartialTemplate(name, partialTemplate)
	}
	// Raymond falls back to process-wide partials when a template has no match.
	// Resolve dynamic selections within this render's registration scope.
	engine.RegisterHelper(selectPartialHelper, func(value any) string {
		name, ok := value.(string)
		if !ok || dependencies[name] == nil {
			panic(ErrRender)
		}
		return name
	})
	engine.RegisterHelper(partialContextHelper, mergePartialContext)
	if len(unregistered) != 0 {
		// Raymond returns error values raised during evaluation to the caller.
		engine.RegisterHelper(missingPartialHelper, func() string { panic(ErrTemplate) })
		for name := range unregistered {
			engine.RegisterPartial(name, "{{"+missingPartialHelper+"}}")
		}
	}
	output, err := engine.Exec(value)
	if ctx.Err() != nil {
		return "", ctx.Err()
	}
	if errors.Is(err, ErrTemplate) {
		return "", ErrTemplate
	}
	if err != nil || len(output) > 4<<20 {
		return "", ErrRender
	}
	return output, nil
}

func callUserHelper(ctx context.Context, helper templating.Helper, arguments ...any) (out string) {
	if ctx.Err() != nil {
		return ""
	}
	for i, argument := range arguments {
		if list, ok := argument.([]any); ok && list == nil {
			arguments[i] = nil
		}
	}
	defer func() {
		if recover() != nil {
			panic(ErrRender)
		}
	}()
	return helper(arguments...)
}

func collectHelperArities(root *template, dependencies map[string]*template) (map[string]struct{}, map[string]struct{}) {
	zeroArgs := make(map[string]struct{}, len(root.zeroArgs))
	multiArgs := make(map[string]struct{}, len(root.multiArgs))
	maps.Copy(zeroArgs, root.zeroArgs)
	maps.Copy(multiArgs, root.multiArgs)
	for _, dep := range dependencies {
		maps.Copy(zeroArgs, dep.zeroArgs)
		maps.Copy(multiArgs, dep.multiArgs)
	}
	return zeroArgs, multiArgs
}

func mixedArityHelpers(zeroArgs, multiArgs map[string]struct{}, helpers map[string]templating.Helper) map[string]struct{} {
	var mixed map[string]struct{}
	for name := range zeroArgs {
		if _, both := multiArgs[name]; !both {
			continue
		}
		if name != "log" && helpers[name] == nil {
			continue
		}
		if mixed == nil {
			mixed = make(map[string]struct{})
		}
		mixed[name] = struct{}{}
	}
	return mixed
}

func hasAnyKey(set, subset map[string]struct{}) bool {
	for name := range subset {
		if _, ok := set[name]; ok {
			return true
		}
	}
	return false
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

func interpolationText(value any) string {
	switch value := value.(type) {
	case map[string]any:
		return "[object Object]"
	case []any:
		parts := make([]string, len(value))
		for index, element := range value {
			parts[index] = interpolationText(element)
		}
		return strings.Join(parts, ",")
	case float64:
		if value == 0 {
			return "0"
		}
		text, _ := json.Marshal(value)
		return string(text)
	default:
		return raymond.Str(value)
	}
}

func parse(source string) (*template, error) {
	return parseWithZeroArgHelpers(source, nil)
}

func parseWithZeroArgHelpers(source string, rewriteZeroArgs map[string]struct{}) (*template, error) {
	if len(source) > 256<<10 || strings.Contains(source, escapeHelper) || strings.Contains(source, missingPartialHelper) ||
		strings.Contains(source, selectPartialHelper) || strings.Contains(source, partialContextHelper) || strings.Contains(source, callZeroArgHelper) {
		return nil, ErrTemplate
	}
	program, err := parser.Parse(source)
	if err != nil {
		return nil, ErrTemplate
	}
	syntax := templateSyntax{
		partialContexts: make(map[int]bool),
		zeroArgs:        make(map[string]struct{}),
		multiArgs:       make(map[string]struct{}),
		rewriteZeroArgs: rewriteZeroArgs,
		zeroArgCalls:    make(map[int]string),
	}
	if !syntax.describe(program, 0) {
		return nil, ErrTemplate
	}
	rewritten := source
	if len(syntax.interpolations) > 0 || len(syntax.partialNames) > 0 || len(syntax.partialContexts) > 0 || len(syntax.zeroArgCalls) > 0 {
		if rewritten, err = syntax.rewrite(source); err != nil {
			return nil, err
		}
	}
	parsed, err := raymond.Parse(rewritten)
	if err != nil {
		return nil, ErrTemplate
	}
	return &template{
		source:    source,
		value:     parsed,
		imports:   syntax.imports,
		dynamic:   len(syntax.partialNames) != 0,
		zeroArgs:  syntax.zeroArgs,
		multiArgs: syntax.multiArgs,
	}, nil
}

type templateSyntax struct {
	imports         []string
	interpolations  []int
	partialNames    []int
	partialContexts map[int]bool // true means the context was implicit
	zeroArgs        map[string]struct{}
	multiArgs       map[string]struct{}
	rewriteZeroArgs map[string]struct{}
	zeroArgCalls    map[int]string
}

func (syntax templateSyntax) rewrite(source string) (string, error) {
	var output strings.Builder
	var bodyBuf strings.Builder
	tokens := lexer.Scan(source)
	start, next := 0, 0
	partial, nested := 0, 0
	var merging bool
	var merged, zeroRewritten int
	var opening lexer.Token
	bodyStart := 0
	for {
		token := tokens.NextToken()
		inMustache := opening.Kind == lexer.TokenOpen || opening.Kind == lexer.TokenOpenUnescaped
		if !inMustache {
			if implicit, found := syntax.partialContexts[token.Pos]; found {
				output.WriteString(source[start:token.Pos])
				output.WriteString("(" + partialContextHelper + " ")
				if implicit {
					output.WriteString("this ")
				}
				start = token.Pos
				merging = true
			}
			if zeroName, found := syntax.zeroArgCalls[token.Pos]; found {
				output.WriteString(source[start:token.Pos])
				output.WriteString(callZeroArgHelper + " " + strconv.Quote(zeroName))
				start = token.Pos + len(token.Val)
				zeroRewritten++
				continue
			}
		} else if zeroName, found := syntax.zeroArgCalls[token.Pos]; found {
			bodyBuf.WriteString(source[bodyStart:token.Pos])
			bodyBuf.WriteString(callZeroArgHelper + " " + strconv.Quote(zeroName))
			bodyStart = token.Pos + len(token.Val)
			zeroRewritten++
			continue
		}
		switch token.Kind {
		case lexer.TokenEOF:
			if next != len(syntax.interpolations) || partial != len(syntax.partialNames) || nested != 0 || merged != len(syntax.partialContexts) || zeroRewritten != len(syntax.zeroArgCalls) {
				return "", ErrTemplate
			}
			output.WriteString(source[start:])
			return output.String(), nil
		case lexer.TokenError:
			return "", ErrTemplate
		case lexer.TokenOpenSexpr:
			if nested != 0 {
				nested++
			} else if partial < len(syntax.partialNames) && token.Pos == syntax.partialNames[partial] {
				output.WriteString(source[start:token.Pos])
				output.WriteString("(" + selectPartialHelper + " ")
				start = token.Pos
				nested = 1
			}
		case lexer.TokenCloseSexpr:
			if nested == 0 {
				continue
			}
			nested--
			if nested == 0 {
				end := token.Pos + len(token.Val)
				output.WriteString(source[start:end])
				output.WriteByte(')')
				start = end
				partial++
			}
		case lexer.TokenOpen, lexer.TokenOpenUnescaped:
			if next < len(syntax.interpolations) && token.Pos == syntax.interpolations[next] {
				opening = token
				bodyStart = token.Pos + len(token.Val)
				bodyBuf.Reset()
			}
		case lexer.TokenClose, lexer.TokenCloseUnescaped:
			if merging {
				output.WriteString(source[start:token.Pos])
				output.WriteByte(')')
				start = token.Pos
				merging = false
				merged++
			}
			if opening.Kind != lexer.TokenOpen && opening.Kind != lexer.TokenOpenUnescaped {
				continue
			}
			output.WriteString(source[start:opening.Pos])
			bodyBuf.WriteString(source[bodyStart:token.Pos])
			body := bodyBuf.String()
			output.WriteString("{{")
			if strings.Contains(opening.Val, "~") {
				output.WriteByte('~')
			}
			output.WriteString(escapeHelper + " (" + body + ")")
			if opening.Kind == lexer.TokenOpenUnescaped || strings.HasSuffix(opening.Val, "&") {
				output.WriteString(" true")
			} else {
				output.WriteString(" false")
			}
			if strings.Contains(token.Val, "~") {
				output.WriteByte('~')
			}
			output.WriteString("}}")
			start = token.Pos + len(token.Val)
			next++
			opening = lexer.Token{}
		}
	}
}

func (syntax *templateSyntax) describe(program *ast.Program, depth int) bool {
	if program == nil {
		return true
	}
	if depth > 32 {
		return false
	}
	for _, raw := range program.Body {
		switch node := raw.(type) {
		case *ast.PartialStatement:
			if node.Hash != nil && len(node.Hash.Pairs) > 0 {
				switch len(node.Params) {
				case 0:
					syntax.partialContexts[node.Hash.Pairs[0].Loc.Pos] = true
				case 1:
					argument := node.Params[0]
					start := argument.Location().Pos
					if path, ok := argument.(*ast.PathExpression); ok && path.Data {
						start--
					}
					syntax.partialContexts[start] = false
				}
				for _, pair := range node.Hash.Pairs {
					syntax.describeNode(pair.Val)
				}
			}
			for _, param := range node.Params {
				syntax.describeNode(param)
			}
			if name, ok := node.Name.(*ast.SubExpression); ok {
				syntax.partialNames = append(syntax.partialNames, name.Loc.Pos)
				syntax.describeExpression(name.Expression, true)
				continue
			}
			name, ok := ast.HelperNameStr(node.Name)
			if !ok || !namePattern.MatchString(name) {
				return false
			}
			syntax.imports = append(syntax.imports, name)
		case *ast.BlockStatement:
			syntax.describeExpression(node.Expression, false)
			if !syntax.describe(node.Program, depth+1) || !syntax.describe(node.Inverse, depth+1) {
				return false
			}
		case *ast.MustacheStatement:
			syntax.interpolations = append(syntax.interpolations, node.Loc.Pos)
			syntax.describeExpression(node.Expression, true)
		}
	}
	return true
}

func (syntax *templateSyntax) describeExpression(expr *ast.Expression, allowZeroRewrite bool) {
	if expr == nil {
		return
	}
	if name := expr.HelperName(); name != "" {
		if len(expr.Params) == 0 {
			syntax.zeroArgs[name] = struct{}{}
			if allowZeroRewrite && syntax.rewriteZeroArgs != nil {
				if _, ok := syntax.rewriteZeroArgs[name]; ok {
					syntax.zeroArgCalls[expr.Path.Location().Pos] = name
				}
			}
		} else {
			syntax.multiArgs[name] = struct{}{}
		}
	}
	for _, param := range expr.Params {
		syntax.describeNode(param)
	}
	if expr.Hash != nil {
		for _, pair := range expr.Hash.Pairs {
			syntax.describeNode(pair.Val)
		}
	}
}

func (syntax *templateSyntax) describeNode(node ast.Node) {
	if sub, ok := node.(*ast.SubExpression); ok {
		syntax.describeExpression(sub.Expression, true)
	}
}

func usedPartials(root *template, available map[string]*template) (map[string]*template, map[string]struct{}, error) {
	used := make(map[string]*template)
	unregistered := make(map[string]struct{})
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
				// A disabled branch may refer to a missing partial. Fail only
				// if rendering actually reaches the reference.
				unregistered[name] = struct{}{}
				continue
			}
			used[name] = nil
			if err := visit(dependency, depth+1); err != nil {
				return err
			}
			used[name] = dependency
		}
		return nil
	}
	return used, unregistered, visit(root, 0)
}
