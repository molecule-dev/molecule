package pdftemplate

import (
	"errors"
	"strings"
	"testing"
)

func TestTemplateInterpolatesTypedMapsAndArrays(t *testing.T) {
	pattern, err := Pattern("[[", "]]")
	if err != nil {
		t.Fatal(err)
	}
	values := map[string]any{
		"items": []map[string]string{{"name": "<go>"}, {"name": "ready"}},
		"parts": []any{"one", nil, []any{true, 3}, map[string]string{"name": "go"}},
		"large": 1.2e21,
	}
	actual, err := Fill(t.Context(), pattern, `[[items.0.name]]|[[items.length]]|[[items.01.name]]|[[items.0]]|[[parts]]|[[large]]`, values)
	if err != nil || actual != `&lt;go&gt;|2||[object Object]|one,,true,3,[object Object]|1.2e+21` {
		t.Fatalf("interpolation did not preserve escaped, JavaScript-compatible values: %q, %v", actual, err)
	}
}

func TestTemplateBoundsEscapedAndCircularValues(t *testing.T) {
	pattern, err := Pattern("", "")
	if err != nil {
		t.Fatal(err)
	}
	cyclic := make([]any, 1)
	cyclic[0] = cyclic
	for _, value := range []any{cyclic, strings.Repeat("&", MaxHTMLBytes/4)} {
		if _, err := Fill(t.Context(), pattern, `{{value}}`, map[string]any{"value": value}); !errors.Is(err, ErrLimit) {
			t.Fatalf("unbounded interpolation returned %v", err)
		}
	}
}
