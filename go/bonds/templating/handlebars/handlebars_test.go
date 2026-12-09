package handlebars_test

import (
	"bytes"
	"encoding/json"
	"errors"
	"os"
	"os/exec"
	"strings"
	"sync"
	"testing"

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
	const source = `{{> (lookup . "selected")}}`
	compiled, err := provider.Compile(t.Context(), source)
	if err != nil {
		t.Fatal(err)
	}
	data := map[string]any{"selected": "go-heading", "title": "<go>"}
	if value, err := provider.RenderCompiled(t.Context(), compiled, data); err != nil || value != "<strong>&lt;go&gt;</strong>" {
		t.Fatalf("dynamic partial did not render the selected escaped template: %q, %v", value, err)
	}
	data["selected"] = "go-unknown"
	if _, err := provider.RenderCompiled(t.Context(), compiled, data); !errors.Is(err, handlebars.ErrRender) {
		t.Fatal("a dynamic partial outside the registered set did not fail safely")
	}
	if err := provider.RegisterPartial("go-recursive", source); err != nil {
		t.Fatal(err)
	}
	data["selected"] = "go-recursive"
	if _, err := provider.RenderCompiled(t.Context(), compiled, data); !errors.Is(err, handlebars.ErrTemplate) {
		t.Fatal("dynamic partial selection allowed a recursive dependency")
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
	actual, err := provider.Render(t.Context(), source, data, templating.RenderOptions{})
	if err != nil {
		t.Fatal(err)
	}
	input, _ := json.Marshal([]any{source, partials, data})
	command := exec.CommandContext(t.Context(), node, "-e", `
const {readFileSync} = require('node:fs');
const hbs = require('handlebars').create();
const [source, partials, data] = JSON.parse(readFileSync(0, 'utf8'));
hbs.registerHelper('upper', (value) => value.toUpperCase());
for (const [name, content] of Object.entries(partials)) hbs.registerPartial(name, content);
process.stdout.write(hbs.compile(source)(data));
`)
	command.Dir = directory
	command.Stdin = bytes.NewReader(input)
	expected, err := command.Output()
	if err != nil {
		t.Fatal("could not render with pinned Node Handlebars")
	}
	if actual != string(expected) {
		t.Fatalf("Go output %q differs from Node Handlebars output %q", actual, expected)
	}
}
