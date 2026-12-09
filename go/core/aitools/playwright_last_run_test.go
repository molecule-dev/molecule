package aitools

import (
	"encoding/json"
	"reflect"
	"strings"
	"testing"
)

func TestPlaywrightLastRunKeepsCompleteSerialGroups(t *testing.T) {
	known := [][]string{{"go-first", "go-failed"}, {"go-other", "go-tail"}}
	observed := [][]string{{"go-failed", "go-other", "go-extra"}}
	const record = `{"status":"failed","failedTests":["go-tail","go-lone",3,null,"go-failed","go-lone",""]}`
	result := NormalizePlaywrightLastRun(record, known, observed)
	encoded, err := json.Marshal(result)
	const expected = `{"status":"failed","failedTests":["go-first","go-failed","go-other","go-tail","go-extra","go-lone"]}`
	if err != nil || string(encoded) != expected {
		t.Fatalf("unexpected native failed-test selection: %s", encoded)
	}
	result.FailedTests[0] = "go-independent"
	if !reflect.DeepEqual(known, [][]string{{"go-first", "go-failed"}, {"go-other", "go-tail"}}) ||
		!reflect.DeepEqual(observed, [][]string{{"go-failed", "go-other", "go-extra"}}) {
		t.Fatal("building a retry selection mutated native serial groups")
	}
}

func TestPlaywrightLastRunFallsBackForUnknownSelection(t *testing.T) {
	for _, record := range []string{
		"",
		`{"failedTests":[`,
		`{"status":"passed","failedTests":[]}`,
		`{"FailedTests":["go-wrong-case"]}`,
		`{"failedTests":"go-test"}`,
		`{"failedTests":[null,"",123]}`,
		`{"failedTests":["` + strings.Repeat("🧪", 101) + `"]}`,
		`{"failedTests":["go-example"],"detail":"` + strings.Repeat("x", 200_001) + `"}`,
	} {
		if result := NormalizePlaywrightLastRun(record, nil, nil); result != nil {
			t.Fatal("an unusable native result selected a subset of tests")
		}
	}
}
