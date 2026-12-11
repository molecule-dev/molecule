package emailtemplates_test

import (
	"strings"
	"testing"

	"github.com/molecule-dev/molecule/go/core/emailtemplates"
)

func TestEmbeddedEmailTemplates(t *testing.T) {
	keys, templates, err := emailtemplates.Defaults()
	if err != nil || len(keys) == 0 || len(templates) != len(keys) {
		t.Fatalf("cannot load transactional templates: %v", err)
	}
	for _, key := range keys {
		template, ok := templates[key]
		if !ok || template.Key != key || template.SubjectKey == "" || template.TextKey == "" ||
			template.HTMLKey == "" || template.DefaultSubject == "" || template.DefaultText == "" || template.DefaultHTML == "" {
			t.Fatalf("incomplete transactional template %q", key)
		}
		for _, variable := range template.Variables {
			placeholder := "{{" + variable + "}}"
			if !strings.Contains(template.DefaultSubject+template.DefaultText+template.DefaultHTML, placeholder) {
				t.Fatalf("template %q variable %q is unused", key, variable)
			}
		}
	}
}
