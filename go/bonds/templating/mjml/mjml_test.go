package mjml_test

import (
	"context"
	"errors"
	"os"
	"strings"
	"testing"

	"github.com/molecule-dev/molecule/go/bonds/templating/mjml"
	"github.com/molecule-dev/molecule/go/core/templating"
)

func TestMJMLNodeResponsiveHTMLLive(t *testing.T) {
	directory := os.Getenv("MOLECULE_TEST_TEMPLATING_NODE_DIR")
	if directory == "" {
		t.Skip("set MOLECULE_TEST_TEMPLATING_NODE_DIR to the pinned Node fixture")
	}
	p, err := mjml.New(mjml.Config{ModuleDirectory: directory, ValidationLevel: mjml.Strict,
		Helpers:  map[string]templating.Helper{"upper": func(values ...any) string { return strings.ToUpper(values[0].(string)) }},
		Partials: map[string]string{"text": "<mj-text>Welcome {{upper team}} {{name}}</mj-text>"}})
	if err != nil {
		t.Fatal(err)
	}
	const source = `<mjml><mj-head><mj-title>Go announcement</mj-title></mj-head><mj-body><mj-section><mj-column>{{> text}}</mj-column></mj-section></mj-body></mjml>`
	input := map[string]any{"team": "molecule", "name": "<go-reader>"}
	rendered, err := p.Render(t.Context(), source, input, templating.RenderOptions{})
	if err != nil || !strings.Contains(strings.ToLower(rendered), "<!doctype html>") || !strings.Contains(rendered, "<title>Go announcement</title>") ||
		!strings.Contains(rendered, "Welcome MOLECULE &lt;go-reader&gt;") || strings.Contains(rendered, "<go-reader>") || !strings.Contains(rendered, "<table") {
		t.Fatalf("responsive compiled email failed escaping, interpolation, or layout: %v", err)
	}
	compiled, err := p.Compile(t.Context(), source)
	if err != nil || !strings.HasPrefix(compiled.ID, "mjml-") {
		t.Fatalf("compiled MJML id = %q, %v", compiled.ID, err)
	}
	if reused, err := p.RenderCompiled(t.Context(), compiled, input); err != nil || reused != rendered {
		t.Fatalf("compiled MJML output drifted: %v", err)
	}
	invalid := `<mjml><mj-body><mj-unknown /></mj-body></mjml>`
	if _, err := p.Render(t.Context(), invalid, nil, templating.RenderOptions{}); !errors.Is(err, mjml.ErrRender) {
		t.Fatalf("strict validation accepted an unknown element: %v", err)
	}
	cancelled, cancel := context.WithCancel(t.Context())
	cancel()
	if _, err := p.Render(cancelled, source, nil, templating.RenderOptions{}); !errors.Is(err, context.Canceled) {
		t.Fatalf("cancelled MJML render = %v", err)
	}
}
