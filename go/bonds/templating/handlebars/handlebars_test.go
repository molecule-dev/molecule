package handlebars_test

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"strings"
	"sync"
	"testing"

	"github.com/mailgun/raymond/v2"

	"github.com/molecule-dev/molecule/go/bonds/templating/handlebars"
	"github.com/molecule-dev/molecule/go/core/templating"
	"github.com/molecule-dev/molecule/go/infrastructure/bond"
)

func TestHandlebarsScopedOptionsAndReusableCompilation(t *testing.T) {
	ctx := t.Context()
	var defaultProvider handlebars.Provider
	if result, err := defaultProvider.Render(ctx, "{{value}}", map[string]any{"value": "<go>"}, templating.RenderOptions{}); err != nil || result != "&lt;go&gt;" {
		t.Fatalf("zero-value provider escapes by default: %q, %v", result, err)
	}
	var registry bond.Registry
	if _, err := templating.Render(ctx, &registry, "", nil, templating.RenderOptions{}); !errors.Is(err, templating.ErrUnbonded) {
		t.Fatalf("unbonded renderer error = %v", err)
	}
	p, err := handlebars.New(handlebars.Config{})
	if err != nil {
		t.Fatal(err)
	}
	if err := templating.SetProvider(&registry, p); err != nil || !templating.HasProvider(&registry) {
		t.Fatalf("bind template provider: %v", err)
	}
	if err := templating.RegisterHelper(&registry, "upper", func(arguments ...any) string { return strings.ToUpper(arguments[0].(string)) }); err != nil {
		t.Fatal(err)
	}
	if err := templating.RegisterPartial(&registry, "header", "<h1>{{upper name}}</h1>{{> note}}"); err != nil {
		t.Fatal(err)
	}
	if err := templating.RegisterPartial(&registry, "note", "{{message}}"); err != nil {
		t.Fatal(err)
	}
	data := map[string]any{"name": "molecule", "message": "<em>saved</em>", "values": []string{"one", "two"}}
	const source = "{{> header}}{{#each values}};{{this}}{{/each}}"
	compiled, err := templating.Compile(ctx, &registry, source)
	if err != nil || !strings.HasPrefix(compiled.ID, "hbs-") || compiled.Source != source {
		t.Fatalf("compiled metadata = %+v, %v", compiled, err)
	}
	if html, err := templating.RenderCompiled(ctx, &registry, compiled, data); err != nil || html != "<h1>MOLECULE</h1>&lt;em&gt;saved&lt;/em&gt;;one;two" {
		t.Fatalf("default render = %q, %v", html, err)
	}
	noEscape := false
	options := templating.RenderOptions{Escape: &noEscape, Partials: map[string]string{"note": "pending {{message}}"},
		Helpers: map[string]templating.Helper{"upper": func(values ...any) string { return "Go " + values[0].(string) }}}
	if html, err := templating.Render(ctx, &registry, "ä {{~message~}} "+source, data, options); err != nil || html != "ä<em>saved</em><h1>Go molecule</h1>pending <em>saved</em>;one;two" {
		t.Fatalf("local options did not isolate escape and helper settings: %q, %v", html, err)
	}
	if err := templating.RegisterPartial(&registry, "note", "new {{message}}"); err != nil {
		t.Fatal(err)
	}
	var parallel sync.WaitGroup
	for range 8 {
		parallel.Go(func() {
			if html, err := templating.RenderCompiled(ctx, &registry, compiled, data); err != nil || html != "<h1>MOLECULE</h1>new &lt;em&gt;saved&lt;/em&gt;;one;two" {
				t.Errorf("compiled template reuse = %q, %v", html, err)
			}
		})
	}
	parallel.Wait()
	if _, err := templating.Render(ctx, &registry, "{{> missing}}", nil, templating.RenderOptions{}); !errors.Is(err, handlebars.ErrTemplate) {
		t.Fatalf("unknown partial error = %v", err)
	}
}

func TestHandlebarsDynamicPartialSelection(t *testing.T) {
	provider, err := handlebars.New(handlebars.Config{Partials: map[string]string{
		"go-heading": "<strong>{{title}}</strong>", "go-note": "{{title}}",
	}})
	if err != nil {
		t.Fatal(err)
	}
	const source = `{{> (lookup (lookup . "option") "selected")}}`
	compiled, err := provider.Compile(t.Context(), source)
	if err != nil {
		t.Fatal(err)
	}
	option := map[string]any{"selected": "go-heading"}
	data := map[string]any{"option": option, "title": "<go>"}
	if value, err := provider.RenderCompiled(t.Context(), compiled, data); err != nil || value != "<strong>&lt;go&gt;</strong>" {
		t.Fatalf("dynamic partial did not render the selected escaped template: %q, %v", value, err)
	}
	option["selected"] = "go-unknown"
	if _, err := provider.RenderCompiled(t.Context(), compiled, data); !errors.Is(err, handlebars.ErrRender) {
		t.Fatal("a dynamic partial outside the registered set did not fail safely")
	}
	const externalPartial = "go-external-template"
	raymond.RegisterPartial(externalPartial, `go-process-wide-template`)
	t.Cleanup(func() { raymond.RemovePartial(externalPartial) })
	option["selected"] = externalPartial
	if value, err := provider.RenderCompiled(t.Context(), compiled, data); value != "" || !errors.Is(err, handlebars.ErrRender) {
		t.Fatal("dynamic selection escaped the provider's partial scope")
	}
	if err := provider.RegisterPartial(externalPartial, `go-provider-template`); err != nil {
		t.Fatal(err)
	}
	if value, err := provider.RenderCompiled(t.Context(), compiled, data); err != nil || value != "go-provider-template" {
		t.Fatal("a scoped partial could not override a separate process-wide registration")
	}
	if err := provider.RegisterPartial("go-recursive", source); err != nil {
		t.Fatal(err)
	}
	option["selected"] = "go-recursive"
	if _, err := provider.RenderCompiled(t.Context(), compiled, data); !errors.Is(err, handlebars.ErrTemplate) {
		t.Fatal("dynamic partial selection allowed a recursive dependency")
	}
}

func TestHandlebarsNoImplicitTemplateLogging(t *testing.T) {
	const sentinel = "go-template-private-fixture"
	if os.Getenv("MOLECULE_TEST_HBS_LOG_CHILD") == "1" {
		var provider handlebars.Provider
		data := map[string]any{"private": sentinel}
		source := `{{log private 2}}{{#ifGt private 2}}yes{{else}}quiet{{/ifGt}}{{#ifMatchesRegexStr "[" private}}yes{{/ifMatchesRegexStr}}`
		if output, err := provider.Render(t.Context(), source, data, templating.RenderOptions{}); err != nil || output != "quiet" {
			t.Fatal("template helpers did not preserve output while suppressing diagnostics")
		}
		return
	}
	executable, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	child := exec.CommandContext(t.Context(), executable, "-test.run=^TestHandlebarsNoImplicitTemplateLogging$")
	child.Env = []string{"MOLECULE_TEST_HBS_LOG_CHILD=1"}
	if output, err := child.CombinedOutput(); err != nil || bytes.Contains(output, []byte(sentinel)) || bytes.Contains(output, []byte("failed to compile regex")) {
		t.Fatal("template diagnostics emitted the rendered data or the child test failed")
	}
}

func TestHandlebarsNodeCompatibilityLive(t *testing.T) {
	directory := os.Getenv("MOLECULE_TEST_TEMPLATING_NODE_DIR")
	if directory == "" {
		t.Skip("set MOLECULE_TEST_TEMPLATING_NODE_DIR to the pinned Node fixture")
	}
	node, err := exec.LookPath("node")
	if err != nil {
		t.Fatal("Node.js is required for Handlebars interoperability")
	}
	source := `{{#if enabled}}{{> header}}{{> (lookup . "selected")}}:{{#each items}} {{@index}}={{this}}{{/each}}{{else}}off{{/if}}`
	partials := map[string]string{"header": "<h1>{{upper label}}</h1>", "go-extra": "<i>{{label}}</i>"}
	data := map[string]any{"enabled": true, "items": []string{"<go>", "ready"}, "label": "fixture", "selected": "go-extra"}
	provider, err := handlebars.New(handlebars.Config{Partials: partials, Helpers: map[string]templating.Helper{"upper": func(args ...any) string {
		return strings.ToUpper(args[0].(string))
	}}})
	if err != nil {
		t.Fatal(err)
	}
	ctx := t.Context()
	noEscape := false
	scoped := templating.RenderOptions{Escape: &noEscape, Partials: map[string]string{"go-extra": "<b>{{label}}</b>"},
		Helpers: map[string]templating.Helper{"upper": func(args ...any) string { return "Go " + args[0].(string) }}}
	actual := map[string]string{}
	collect := func(name string, text string, err error) {
		t.Helper()
		if err != nil {
			t.Fatalf("could not render %s: %v", name, err)
		}
		actual[name] = text
	}
	text, err := provider.Render(ctx, source, data, templating.RenderOptions{})
	collect("default", text, err)
	text, err = provider.Render(ctx, "ä {{~label~}} "+source, data, scoped)
	collect("scoped", text, err)
	compiled, err := provider.Compile(ctx, source)
	if err != nil || compiled.Source != source || !strings.HasPrefix(compiled.ID, "hbs-") {
		t.Fatal("Go changed the compiled source and identifier contract")
	}
	text, err = provider.RenderCompiled(ctx, compiled, data)
	collect("compiled", text, err)
	if err := provider.RegisterPartial("go-extra", "<strong>{{label}}</strong>"); err != nil {
		t.Fatal(err)
	}
	text, err = provider.RenderCompiled(ctx, compiled, data)
	collect("registered", text, err)
	text, err = provider.Render(ctx, `{{metacharacters}} | {{{metacharacters}}}`, map[string]any{"metacharacters": "<>&'\"`="}, templating.RenderOptions{})
	collect("metacharacters", text, err)
	const nested = "<p>\n  {{label}}\n  {{#with person}}{{../label}}|{{label}}{{/with}}\n  {{upper \"a}}b\"}}\n</p>"
	text, err = provider.Render(ctx, nested, map[string]any{"label": "<go>", "person": map[string]string{"label": "<&>"}}, templating.RenderOptions{})
	collect("nested-whitespace", text, err)
	const optionalPartial = `{{#if enabled}}{{> go-optional}}{{else}}off{{/if}}`
	text, err = provider.Render(ctx, optionalPartial, map[string]any{"enabled": false}, templating.RenderOptions{})
	collect("disabled-partial", text, err)
	if _, err := provider.Render(ctx, optionalPartial, map[string]any{"enabled": true}, templating.RenderOptions{}); !errors.Is(err, handlebars.ErrTemplate) {
		t.Fatal("an active missing partial did not cause a rendering error")
	}
	raw, err := handlebars.New(handlebars.Config{Escape: &noEscape, Partials: partials})
	if err != nil {
		t.Fatal(err)
	}
	escape := true
	for _, setting := range []struct {
		name   string
		escape *bool
	}{{name: "raw-global"}, {name: "escaped-override", escape: &escape}} {
		text, err := raw.Render(ctx, `{{label}}:{{> go-extra}}`, map[string]any{"label": "<go>"}, templating.RenderOptions{Escape: setting.escape, Partials: partials})
		collect(setting.name, text, err)
	}
	if _, err := raw.Render(ctx, `{{> go-extra}}`, data, templating.RenderOptions{}); err != nil {
		t.Fatal(err)
	}
	if text, err := raw.Render(ctx, `{{> go-extra}}`, map[string]any{"label": "<go>"}, templating.RenderOptions{Escape: &escape}); err != nil || text != "<i>&lt;go&gt;</i>" {
		t.Fatal("a previous raw render changed the next caller's partial escape setting")
	}
	const builtins = `{{#if (lookup values "off")}}on{{else}}off{{/if}}|{{#if (lookup values "empty")}}on{{else}}off{{/if}}|{{#if values.zero includeZero=true}}zero{{/if}}|{{#unless values.zero}}unless{{/unless}}|{{#with values.zero}}{{this}}{{/with}}|{{#with (lookup values "user")}}{{name}}{{/with}}|{{lookup items -1}}|{{lookup items 1}}|{{lookup text "length"}}`
	builtinData := map[string]any{
		"values": map[string]any{"off": false, "empty": map[string]any{}, "zero": 0, "user": map[string]any{"name": "<go>"}},
		"items":  []int{0, 3}, "text": "🌱ä",
	}
	text, err = provider.Render(ctx, builtins, builtinData, templating.RenderOptions{})
	collect("typed-builtins", text, err)
	const interpolation = `{{items}} | {{{items}}} | {{& items}} | {{record}} | {{missing}} | {{large}} | {{small}}`
	interpolationData := map[string]any{
		"items":  []any{"<go>", nil, []any{true, 3}, map[string]any{"label": "go-hidden"}},
		"record": map[string]string{"label": "go-value"}, "large": 1.2e21, "small": 1.2e-7,
	}
	text, err = provider.Render(ctx, interpolation, interpolationData, templating.RenderOptions{})
	collect("interpolation", text, err)
	text, err = provider.Render(ctx, interpolation, interpolationData, templating.RenderOptions{Escape: &noEscape})
	collect("unescaped-interpolation", text, err)
	const namedPartial = `{{> go-labeled label="<root>"}} | {{> go-labeled widget label="<scoped>"}} | {{> (lookup . "selector") @root label=(lookup widget "label")}} | {{> go-labeled (lookup . "widget") suffix="go-scoped"}}`
	namedPartials := map[string]string{"go-labeled": "{{label}}:{{suffix}}"}
	namedData := map[string]any{"selector": "go-labeled", "label": "<go-original>", "suffix": "go-root",
		"widget": map[string]any{"label": "<go-widget>", "suffix": "go-widget"}}
	text, err = provider.Render(ctx, namedPartial, namedData, templating.RenderOptions{Partials: namedPartials})
	collect("partial-context-and-hash", text, err)
	input, _ := json.Marshal([]any{source, partials, data, nested, builtins, builtinData, optionalPartial, interpolation, interpolationData, namedPartial, namedPartials, namedData})
	command := exec.CommandContext(ctx, node, "--input-type=module", "-e", `
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createProvider} from '@molecule/api-templating-handlebars';
const [source, partials, data, nested, builtins, builtinData, optionalPartial, interpolation, interpolationData, namedPartial, namedPartials, namedData] = JSON.parse(readFileSync(0, 'utf8'));
const engine = createProvider({partials});
engine.registerHelper('upper', (value) => value.toUpperCase());
const result = {};
result.default = await engine.render(source, data);
result.scoped = await engine.render('ä {{~label~}} ' + source, data, {
    escape: false,
    helpers: {upper: (value) => 'Go ' + value},
    partials: {'go-extra': '<b>{{label}}</b>'},
});
const compiled = await engine.compile(source);
assert.equal(compiled.source, source);
assert.match(compiled.id, /^hbs-/);
result.compiled = await engine.renderCompiled(compiled, data);
engine.registerPartial('go-extra', '<strong>{{label}}</strong>');
result.registered = await engine.renderCompiled(compiled, data);
result.metacharacters = await engine.render('{{metacharacters}} | {{{metacharacters}}}', {
    metacharacters: String.fromCharCode(60, 62, 38, 39, 34, 96, 61),
});
result['nested-whitespace'] = await engine.render(nested, {label: '<go>', person: {label: '<&>'}});
result['disabled-partial'] = await engine.render(optionalPartial, {enabled: false});
await assert.rejects(engine.render(optionalPartial, {enabled: true}));
result['typed-builtins'] = await engine.render(builtins, builtinData);
result.interpolation = await engine.render(interpolation, interpolationData);
result['unescaped-interpolation'] = await engine.render(interpolation, interpolationData, {escape: false});
result['partial-context-and-hash'] = await engine.render(namedPartial, namedData, {partials: namedPartials});
const raw = createProvider({escape: false, partials});
result['raw-global'] = await raw.render('{{label}}:{{> go-extra}}', {label: '<go>'}, {partials});
result['escaped-override'] = await raw.render('{{label}}:{{> go-extra}}', {label: '<go>'}, {escape: true, partials});
await assert.rejects(engine.render('{{> go-unregistered}}', {}));
process.stdout.write(JSON.stringify(result));
`)
	command.Dir = directory
	command.Env = []string{"PATH=" + os.Getenv("PATH")}
	command.Stdin = bytes.NewReader(input)
	output, err := command.Output()
	var expected map[string]string
	if err != nil || json.Unmarshal(output, &expected) != nil || len(expected) != len(actual) {
		t.Fatal("could not verify all cases with the published Handlebars provider")
	}
	for name, output := range actual {
		if published := expected[name]; output != published {
			t.Errorf("%s: Go output %q differs from the published provider output %q", name, output, published)
		}
	}
}

func TestHandlebarsZeroArgAndVariadicHelpers(t *testing.T) {
	ctx := t.Context()
	p, err := handlebars.New(handlebars.Config{
		Helpers: map[string]templating.Helper{
			"greet": func(args ...any) string {
				if len(args) == 0 {
					return "<b>Hello</b>"
				}
				parts := make([]string, len(args))
				for i, a := range args {
					if a == nil {
						parts[i] = "guest"
					} else {
						parts[i] = fmt.Sprint(a)
					}
				}
				return "Hi " + strings.Join(parts, " ")
			},
		},
		Partials: map[string]string{
			"banner": "{{greet}}|{{greet name}}",
			"tag":    "TAG:{{label}}",
		},
	})
	if err != nil {
		t.Fatal(err)
	}

	// Zero-arg helper alone (escaped, unescaped, and inside #if subexpression).
	out, err := p.Render(ctx, "{{greet}}|{{{greet}}}|{{#if (greet)}}ok{{/if}}", nil, templating.RenderOptions{})
	if err != nil || out != "&lt;b&gt;Hello&lt;/b&gt;|<b>Hello</b>|ok" {
		t.Fatalf("zero-arg helper render = %q, %v", out, err)
	}

	// Overriding a zero-arg helper via RegisterHelper (exact TS provider.test.ts case).
	if err := p.RegisterHelper("hello", func(...any) string { return "Hello" }); err != nil {
		t.Fatal(err)
	}
	if err := p.RegisterHelper("hello", func(...any) string { return "Hi" }); err != nil {
		t.Fatal(err)
	}
	out, err = p.Render(ctx, "{{hello}}", nil, templating.RenderOptions{})
	if err != nil || out != "Hi" {
		t.Fatalf("overridden zero-arg helper = %q, %v", out, err)
	}

	// Mixed 0-arg, 1-arg, 2-arg, missing-arg (nil), subexpression, and partial calls to the SAME helper.
	const mixedSource = `{{greet}}|{{greet name}}|{{greet "Dr" name}}|{{greet missing}}|{{> banner}}|{{#if (greet)}}Y{{/if}}`
	out, err = p.Render(ctx, mixedSource, map[string]any{"name": "Ada"}, templating.RenderOptions{})
	const wantMixed = `&lt;b&gt;Hello&lt;/b&gt;|Hi Ada|Hi Dr Ada|Hi guest|&lt;b&gt;Hello&lt;/b&gt;|Hi Ada|Y`
	if err != nil || out != wantMixed {
		t.Fatalf("mixed-arity helper = %q, want %q, err=%v", out, wantMixed, err)
	}

	// Dynamic partial name AND partial hash value using a mixed-arity helper.
	if err := p.RegisterHelper("pick", func(args ...any) string {
		if len(args) == 0 {
			return "tag"
		}
		return fmt.Sprint(args[0])
	}); err != nil {
		t.Fatal(err)
	}
	out, err = p.Render(ctx, `{{> (pick) label=(pick)}}|{{pick "v"}}`, nil, templating.RenderOptions{})
	if err != nil || out != "TAG:tag|v" {
		t.Fatalf("mixed-arity helper in dynamic partial/hash = %q, %v", out, err)
	}

	// Zero-arg and multi-arg {{log}} both stay silent without crashing.
	out, err = p.Render(ctx, `{{log}}{{log "a" "b"}}clean`, nil, templating.RenderOptions{})
	if err != nil || out != "clean" {
		t.Fatalf("log helper render = %q, %v", out, err)
	}

	// Panicking user helper (runtime.Error or string panic) returns ErrRender instead of crashing.
	if err := p.RegisterHelper("boom", func(args ...any) string { return args[0].(string) }); err != nil {
		t.Fatal(err)
	}
	if _, err := p.Render(ctx, "{{boom missing}}", nil, templating.RenderOptions{}); !errors.Is(err, handlebars.ErrRender) {
		t.Fatalf("panicking helper = %v, want ErrRender", err)
	}
}

func TestHandlebarsConfigEscapeBuiltinsAndErrors(t *testing.T) {
	ctx := t.Context()
	noEscape, doEscape := false, true
	raw, err := handlebars.New(handlebars.Config{
		Escape:   &noEscape,
		Partials: map[string]string{"box": "<div>{{body}}</div>"},
	})
	if err != nil {
		t.Fatal(err)
	}
	if raw.Name() != "handlebars" {
		t.Fatalf("provider name = %q, want handlebars", raw.Name())
	}

	// Config Escape=false applies to both Render and Compile/RenderCompiled.
	compiledA, err := raw.Compile(ctx, "{{body}}")
	if err != nil {
		t.Fatal(err)
	}
	compiledB, err := raw.Compile(ctx, "{{body}}")
	if err != nil {
		t.Fatal(err)
	}
	if compiledA.ID == compiledB.ID || !strings.HasPrefix(compiledA.ID, "hbs-") {
		t.Fatalf("compiled IDs not unique: %q vs %q", compiledA.ID, compiledB.ID)
	}
	data := map[string]any{"body": "<b>ok</b>"}
	if out, err := raw.RenderCompiled(ctx, compiledA, data); err != nil || out != "<b>ok</b>" {
		t.Fatalf("RenderCompiled with Escape=false = %q, %v", out, err)
	}
	// Per-render Escape=true overrides config Escape=false without leaking.
	if out, err := raw.Render(ctx, "{{> box}}", data, templating.RenderOptions{Escape: &doEscape}); err != nil || out != "<div>&lt;b&gt;ok&lt;/b&gt;</div>" {
		t.Fatalf("per-render Escape=true = %q, %v", out, err)
	}
	if out, err := raw.Render(ctx, "{{> box}}", data, templating.RenderOptions{}); err != nil || out != "<div><b>ok</b></div>" {
		t.Fatalf("subsequent raw render leaked Escape=true: %q, %v", out, err)
	}

	// Cross-provider compiled template is rejected with ErrTemplate.
	other, err := handlebars.New(handlebars.Config{})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := other.RenderCompiled(ctx, compiledA, data); !errors.Is(err, handlebars.ErrTemplate) {
		t.Fatalf("cross-provider RenderCompiled = %v, want ErrTemplate", err)
	}

	// Builtins: #if, #unless, #with, #each, lookup, interpolation of structured values, partial hash merge.
	const tpl = `{{#if emptyObj}}T{{else}}F{{/if}}|{{#if zero includeZero=true}}Z{{/if}}|{{#unless zero}}U{{/unless}}|` +
		`{{#with user}}{{name}}:{{../top}}{{else}}none{{/with}}|{{#each list}}{{@index}}={{this}};{{/each}}|` +
		`{{lookup list 1}}|{{lookup list "length"}}|{{lookup text "length"}}|{{lookup text 0}}|{{obj}}|{{list}}|{{> item label="override"}}`
	out, err := other.Render(ctx, tpl, map[string]any{
		"emptyObj": map[string]any{},
		"zero":     0,
		"top":      "root",
		"user":     map[string]any{"name": "<Ada>"},
		"list":     []any{"a", "<b>"},
		"text":     "🌱x",
		"obj":      map[string]any{"k": 1},
		"label":    "orig",
		"suffix":   "end",
	}, templating.RenderOptions{
		Partials: map[string]string{"item": "{{label}}-{{suffix}}"},
	})
	const wantBuiltins = `T|Z|U|&lt;Ada&gt;:root|0=a;1=&lt;b&gt;;|&lt;b&gt;|2|3|` + "\ufffd" + `|[object Object]|a,&lt;b&gt;|override-end`
	if err != nil {
		t.Fatalf("builtins render failed: %v", err)
	}
	// Note: UTF-16 code unit 0 of "🌱" is high surrogate 0xD83C -> Go string(rune(0xD83C)) -> U+FFFD replacement char.
	if out != wantBuiltins {
		t.Fatalf("builtins render = %q, want %q", out, wantBuiltins)
	}

	// Disabled branch referencing an unregistered partial succeeds; active branch returns ErrTemplate.
	const optPartial = `{{#if show}}{{> missing}}{{else}}safe{{/if}}`
	if out, err := other.Render(ctx, optPartial, map[string]any{"show": false}, templating.RenderOptions{}); err != nil || out != "safe" {
		t.Fatalf("disabled missing partial = %q, %v", out, err)
	}
	if _, err := other.Render(ctx, optPartial, map[string]any{"show": true}, templating.RenderOptions{}); !errors.Is(err, handlebars.ErrTemplate) {
		t.Fatalf("active missing partial = %v, want ErrTemplate", err)
	}

	// Validation, cancellation, and nil-receiver safety.
	if err := other.RegisterHelper("bad name", func(...any) string { return "" }); !errors.Is(err, handlebars.ErrTemplate) {
		t.Fatalf("invalid helper name = %v, want ErrTemplate", err)
	}
	if err := other.RegisterHelper("nilHelper", nil); !errors.Is(err, handlebars.ErrTemplate) {
		t.Fatalf("nil helper = %v, want ErrTemplate", err)
	}
	if err := other.RegisterPartial("bad name", "x"); !errors.Is(err, handlebars.ErrTemplate) {
		t.Fatalf("invalid partial name = %v, want ErrTemplate", err)
	}
	if _, err := other.Render(ctx, "{{#if a}}", nil, templating.RenderOptions{}); !errors.Is(err, handlebars.ErrTemplate) {
		t.Fatalf("unclosed block = %v, want ErrTemplate", err)
	}
	canceled, cancel := context.WithCancel(ctx)
	cancel()
	if _, err := other.Render(canceled, "{{a}}", nil, templating.RenderOptions{}); !errors.Is(err, context.Canceled) {
		t.Fatalf("canceled Render = %v, want context.Canceled", err)
	}
	if _, err := other.Compile(canceled, "{{a}}"); !errors.Is(err, context.Canceled) {
		t.Fatalf("canceled Compile = %v, want context.Canceled", err)
	}
	var nilProvider *handlebars.Provider
	if _, err := nilProvider.Render(ctx, "hi", nil, templating.RenderOptions{}); !errors.Is(err, handlebars.ErrTemplate) {
		t.Fatalf("nil provider Render = %v, want ErrTemplate", err)
	}
	if _, err := nilProvider.Compile(ctx, "hi"); !errors.Is(err, handlebars.ErrTemplate) {
		t.Fatalf("nil provider Compile = %v, want ErrTemplate", err)
	}
	if err := nilProvider.RegisterHelper("h", func(...any) string { return "" }); !errors.Is(err, handlebars.ErrTemplate) {
		t.Fatalf("nil provider RegisterHelper = %v, want ErrTemplate", err)
	}
	if err := nilProvider.RegisterPartial("p", "hi"); !errors.Is(err, handlebars.ErrTemplate) {
		t.Fatalf("nil provider RegisterPartial = %v, want ErrTemplate", err)
	}
}
