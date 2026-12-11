package validation

import (
	"encoding/json"
	"errors"
	"os"
	"testing"
)

func TestTypeScriptValidationUtilities(t *testing.T) {
	raw, err := os.ReadFile("testdata/contract.json")
	if err != nil {
		t.Fatal(err)
	}
	var data struct {
		UUID []struct {
			Value   string
			Matches bool
		}
		Email []struct {
			Value  string
			Loose  bool
			Strict bool
		}
	}
	if err := json.Unmarshal(raw, &data); err != nil || len(data.UUID) == 0 || len(data.Email) == 0 {
		t.Fatal("invalid TypeScript utility fixture")
	}
	for _, item := range data.UUID {
		if IsUUID(item.Value) != item.Matches {
			t.Fatalf("UUID verdict differed from TypeScript for %q", item.Value)
		}
	}
	for _, item := range data.Email {
		if IsEmail(item.Value, false) != item.Loose || IsEmail(item.Value, true) != item.Strict {
			t.Fatalf("email verdict differed from TypeScript for %q", item.Value)
		}
	}
}

func TestValidateReturnsStructuredFieldDiagnostics(t *testing.T) {
	want := Issue{Field: "go-field", Code: "invalid_type", Message: "Expected a string"}
	schema := Schema[string](func(value any) (string, []Issue) {
		if typed, ok := value.(string); ok {
			return typed, nil
		}
		return "", []Issue{want}
	})
	if data, err := Validate(schema, "go-fixture"); err != nil || data != "go-fixture" {
		t.Fatal("valid typed input was not returned")
	}
	var issues *IssuesError
	if data, err := Validate(schema, 42); data != "" || !errors.As(err, &issues) || len(issues.Issues) != 1 ||
		issues.Issues[0] != want || err.Error() != "go-field: Expected a string" {
		t.Fatal("invalid typed input did not expose its structured diagnostic")
	}
}
