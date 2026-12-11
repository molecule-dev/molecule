package task

import (
	"encoding/json"
	"net/url"
	"os"
	"slices"
	"strings"
	"testing"

	"github.com/molecule-dev/molecule/go/utilities/validation"
)

func TestTaskValidationAgainstTypeScript(t *testing.T) {
	raw, err := os.ReadFile("testdata/validation.json")
	if err != nil {
		t.Fatal(err)
	}
	var fixture struct {
		Source string `json:"source"`
		Zod    string `json:"zod"`
		Cases  []struct {
			Name   string             `json:"name"`
			Mode   string             `json:"mode"`
			Input  json.RawMessage    `json:"input"`
			Issues []validation.Issue `json:"issues"`
		} `json:"cases"`
	}
	if err := json.Unmarshal(raw, &fixture); err != nil || fixture.Source == "" || fixture.Zod == "" || len(fixture.Cases) == 0 {
		t.Fatal("TypeScript task fixture is invalid")
	}
	for _, sample := range fixture.Cases {
		t.Run(sample.Name, func(t *testing.T) {
			var issues []validation.Issue
			switch sample.Mode {
			case "create", "update":
				_, issues = DecodeInput(sample.Input, sample.Mode == "create")
			case "reorder":
				_, issues = DecodePositions(sample.Input)
			case "query":
				var fields map[string]json.RawMessage
				if err := json.Unmarshal(sample.Input, &fields); err != nil {
					t.Fatal(err)
				}
				query := make(url.Values, len(fields))
				for name, value := range fields {
					if validation.JSONType(value) == "array" {
						var values []string
						if err := json.Unmarshal(value, &values); err != nil {
							t.Fatal(err)
						}
						query[name] = values
					} else {
						var single string
						if err := json.Unmarshal(value, &single); err != nil {
							t.Fatal(err)
						}
						query.Set(name, single)
					}
				}
				_, issues = DecodeQuery(query)
			default:
				t.Fatalf("unknown fixture mode %q", sample.Mode)
			}
			if !slices.Equal(issues, sample.Issues) {
				t.Fatalf("validation issues = %+v, want %+v", issues, sample.Issues)
			}
		})
	}
	for length := range 2 {
		body := json.RawMessage(`{"title":"` + strings.Repeat("🧪", 1000+length) + `"}`)
		if _, issues := DecodeInput(body, true); len(issues) != length {
			t.Fatal("title limits did not count Unicode code points")
		}
	}
}
