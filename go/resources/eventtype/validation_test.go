package eventtype

import (
	"encoding/json"
	"os"
	"slices"
	"testing"

	"github.com/molecule-dev/molecule/go/utilities/validation"
)

func TestTypeScriptValidationContract(t *testing.T) {
	data, err := os.ReadFile("testdata/validation.json")
	if err != nil {
		t.Fatal(err)
	}
	var fixtures struct {
		Cases []struct {
			Method string
			Input  json.RawMessage
			Issues []validation.Issue
		}
	}
	if err := json.Unmarshal(data, &fixtures); err != nil || len(fixtures.Cases) == 0 {
		t.Fatalf("could not read the pinned TypeScript validation fixtures: %v", err)
	}
	for _, fixture := range fixtures.Cases {
		var actual []validation.Issue
		switch fixture.Method {
		case "create", "update":
			_, actual = DecodeInput(fixture.Input, fixture.Method == "create")
		case "rules":
			_, actual = DecodeRules(fixture.Input)
		case "query":
			var values struct{ Date json.RawMessage }
			if err := json.Unmarshal(fixture.Input, &values); err != nil {
				t.Fatal(err)
			}
			var dates []string
			switch validation.JSONType(values.Date) {
			case "array":
				if err := json.Unmarshal(values.Date, &dates); err != nil {
					t.Fatal(err)
				}
			case "string":
				var date string
				if err := json.Unmarshal(values.Date, &date); err != nil {
					t.Fatal(err)
				}
				dates = []string{date}
			}
			_, actual = AvailabilityDate(dates)
		default:
			t.Fatalf("unrecognized fixture method %q", fixture.Method)
		}
		if !slices.Equal(actual, fixture.Issues) {
			t.Errorf("%s/%s: got %+v, want %+v", fixture.Method, fixture.Input, actual, fixture.Issues)
		}
	}
}
