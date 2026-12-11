package mjml_test

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/templating/mjml"
	"github.com/molecule-dev/molecule/go/core/templating"
)

func TestMJMLMatchesPublishedCompilerAndIncludes(t *testing.T) {
	directory := os.Getenv("MOLECULE_TEST_TEMPLATING_NODE_DIR")
	if directory == "" {
		t.Skip("requires the locally installed published MJML provider")
	}
	if !filepath.IsAbs(directory) {
		t.Fatal("use an absolute path for the pinned TypeScript MJML fixture")
	}
	outer := t.TempDir()
	root := filepath.Join(outer, "go-template-root")
	if err := os.Mkdir(root, 0700); err != nil {
		t.Fatal(err)
	}
	const source = `<mjml><mj-body><mj-section><mj-column><mj-text>{{> badge}} {{label}}</mj-text><mj-include path="./go-fragment.mjml" /></mj-column></mj-section></mj-body></mjml>`
	const invalid = `<mjml><mj-body><mj-unknown /></mj-body></mjml>`
	path := filepath.Join(root, "go-main.mjml")
	for filename, content := range map[string]string{
		path: source, filepath.Join(root, "go-fragment.mjml"): `<mj-text>go-include-content</mj-text>`,
		filepath.Join(outer, "go-outside.mjml"): `<mj-text>go-outside-private-fixture</mj-text>`,
	} {
		if err := os.WriteFile(filename, []byte(content), 0600); err != nil {
			t.Fatal(err)
		}
	}
	const script = `
import assert from 'node:assert/strict';
import {createProvider} from '@molecule/api-templating-mjml';
const [filePath,markup,invalid] = process.argv.slice(1);
const data = {team:'go-runtime',label:'<b>go-label</b>'};
const config = {validationLevel:'strict',filePath,helpers:{upper:value=>value.toUpperCase()},partials:{badge:'{{upper team}}'}};
const p = createProvider(config);
const render = await p.render(markup,data);
assert.match(render,/go-include-content/);
assert.match(render,/&lt;b&gt;go-label&lt;\/b&gt;/);
const overrides = await p.render(markup,data,{escape:false,partials:{badge:'go-override'}});
assert.match(overrides,/<b>go-label<\/b>/);
assert.match(overrides,/go-override/);
const second = await p.compile(markup);
const other = await p.compile(markup);
assert.notEqual(second.id,other.id);
const compiled = await p.renderCompiled(second,data);
assert.equal(compiled,render);
await assert.rejects(p.render(invalid,data));
const lenient = await p.renderCompiled(await p.compile(invalid),data);
assert.match(lenient,/<html/i);
p.registerHelper('upper',value=>'go-registered:'+value);
p.registerPartial('badge','{{upper team}}');
const registered = await p.renderCompiled(second,data);
assert.match(registered,/go-registered:go-runtime/);
const minified = await createProvider({...config,minify:true}).render(markup,data);
assert.ok(minified.length<render.length);
const beautified = await createProvider({...config,beautify:true}).render(markup,data);
const skip = await createProvider({validationLevel:'skip'}).render(invalid,data);
const disabled = await createProvider().render(markup,data,{partials:{badge:'go-default'}});
assert.doesNotMatch(disabled,/go-include-content/);
process.stdout.write(JSON.stringify({render,overrides,compiled,lenient,registered,minified,beautified,skip,disabled}));
`
	ctx, cancel := context.WithTimeout(t.Context(), 30*time.Second)
	defer cancel()
	command := exec.CommandContext(ctx, "node", "--input-type=module", "--eval", script, path, source, invalid)
	command.Dir = directory
	command.Env = []string{"PATH=" + os.Getenv("PATH"), "TZ=UTC"}
	output, err := command.Output()
	var published map[string]string
	if err != nil || json.Unmarshal(output, &published) != nil || len(published) != 9 {
		t.Fatal("the published MJML provider did not complete its local template fixture")
	}
	settings := mjml.Config{ModuleDirectory: directory, FilePath: path, ValidationLevel: mjml.Strict,
		Helpers:  map[string]templating.Helper{"upper": func(values ...any) string { return strings.ToUpper(values[0].(string)) }},
		Partials: map[string]string{"badge": "{{upper team}}"}}
	p, err := mjml.New(settings)
	if err != nil {
		t.Fatal(err)
	}
	input := map[string]any{"team": "go-runtime", "label": "<b>go-label</b>"}
	checked := func(value string, err error) string {
		t.Helper()
		if err != nil || value == "" {
			t.Fatalf("Go MJML did not compile the fixture: %v", err)
		}
		return value
	}
	compile := func(template string) templating.Compiled {
		t.Helper()
		value, err := p.Compile(ctx, template)
		if err != nil || value.ID == "" {
			t.Fatalf("Go MJML could not compile the Handlebars template: %v", err)
		}
		return value
	}
	result := map[string]string{"render": checked(p.Render(ctx, source, input, templating.RenderOptions{}))}
	escape := false
	result["overrides"] = checked(p.Render(ctx, source, input, templating.RenderOptions{Escape: &escape, Partials: map[string]string{"badge": "go-override"}}))
	compiled := compile(source)
	if compiled.ID == compile(source).ID {
		t.Fatal("repeated compilation reused a compiled template identity")
	}
	result["compiled"] = checked(p.RenderCompiled(ctx, compiled, input))
	if _, err := p.Render(ctx, invalid, input, templating.RenderOptions{}); !errors.Is(err, mjml.ErrRender) {
		t.Fatal("strict render accepted invalid MJML")
	}
	result["lenient"] = checked(p.RenderCompiled(ctx, compile(invalid), input))
	if err := p.RegisterHelper("upper", func(values ...any) string { return "go-registered:" + values[0].(string) }); err != nil {
		t.Fatal(err)
	}
	if err := p.RegisterPartial("badge", "{{upper team}}"); err != nil {
		t.Fatal(err)
	}
	result["registered"] = checked(p.RenderCompiled(ctx, compiled, input))
	settings.Minify = true
	minified, err := mjml.New(settings)
	if err != nil {
		t.Fatal(err)
	}
	result["minified"] = checked(minified.Render(ctx, source, input, templating.RenderOptions{}))
	settings.Minify, settings.Beautify = false, true
	beautified, err := mjml.New(settings)
	if err != nil {
		t.Fatal(err)
	}
	result["beautified"] = checked(beautified.Render(ctx, source, input, templating.RenderOptions{}))
	skip, err := mjml.New(mjml.Config{ModuleDirectory: directory, ValidationLevel: mjml.Skip})
	if err != nil {
		t.Fatal(err)
	}
	result["skip"] = checked(skip.Render(ctx, invalid, input, templating.RenderOptions{}))
	defaults, err := mjml.New(mjml.Config{ModuleDirectory: directory})
	if err != nil {
		t.Fatal(err)
	}
	result["disabled"] = checked(defaults.Render(ctx, source, input, templating.RenderOptions{Partials: map[string]string{"badge": "go-default"}}))
	if !reflect.DeepEqual(result, published) {
		for name, expected := range published {
			if result[name] != expected {
				t.Errorf("%s output differed from the published MJML provider", name)
			}
		}
	}
	escapeRoot := strings.Replace(source, "./go-fragment.mjml", "../go-outside.mjml", 1)
	if output, _ := p.Render(ctx, escapeRoot, input, templating.RenderOptions{}); strings.Contains(output, "go-outside-private-fixture") {
		t.Fatal("an include resolved outside its configured directory")
	}
}
