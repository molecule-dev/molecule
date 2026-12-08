package formulaengine

import (
	"bytes"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"testing"
)

const sheetReference = `
const fs = require("node:fs");
const path = require("node:path");
const { Sheet } = require(path.join(process.argv[1], "sheet.js"));
const { BUILTIN_FUNCTIONS } = require(path.join(process.argv[1], "functions.js"));
const formulas = JSON.parse(fs.readFileSync(0, "utf8"));
const options = { now: () => new Date("2026-12-07T19:08:07.000Z") };
const sheet = new Sheet();
Object.entries({ A1: 1, A2: 2, A3: 3, B1: "go-first", B2: "GO-second", B3: "other", C1: 10, C2: 20, C3: 30 })
    .forEach(([reference, value]) => sheet.setValue(reference, value, options));
const values = formulas.map(formula => sheet.evaluateFormula(formula, options));
const transitions = [];
sheet.setFormula("D1", "=SUM(A1:A3)", options);
sheet.setFormula("E1", "=D1*2", options);
transitions.push(sheet.getValue("E1"));
sheet.setFormula("A1", "=E1", options);
transitions.push(sheet.getValue("E1"));
sheet.clear("A1", options);
transitions.push(sheet.getValue("E1"));
process.stdout.write(JSON.stringify({ values, transitions, builtins: Object.keys(BUILTIN_FUNCTIONS).sort() }));
`

func TestTypeScriptFormulaInteroperabilityLive(t *testing.T) {
	reference := os.Getenv("MOLECULE_TEST_FORMULA_TS_DIR")
	if reference == "" {
		t.Skip("set MOLECULE_TEST_FORMULA_TS_DIR to the compiled Molecule formula-engine source")
	}
	reference, err := filepath.Abs(reference)
	if err != nil {
		t.Fatal(err)
	}
	var expressions []string
	for _, fixture := range formulaCases {
		expressions = append(expressions, fixture.formula)
	}
	input, err := json.Marshal(expressions)
	if err != nil {
		t.Fatal(err)
	}
	node := exec.CommandContext(t.Context(), "node", "-e", sheetReference, reference)
	node.Stdin = bytes.NewReader(input)
	output, err := node.Output()
	if err != nil {
		t.Fatalf("TypeScript reference execution failed: %v", err)
	}
	var observed struct {
		Values      []any
		Transitions []any
		Builtins    []string
	}
	if err := json.Unmarshal(output, &observed); err != nil {
		t.Fatal("TypeScript reference returned invalid JSON")
	}
	if len(observed.Values) != len(expressions) || !reflect.DeepEqual(observed.Builtins, BuiltinNames()) {
		t.Fatal("Go and TypeScript reported different formula or builtin coverage")
	}
	sheet := newFixtureSheet(t)
	options := EvaluateOptions{Now: fixtureClock}
	for i, formula := range expressions {
		actual := comparableValue(t, sheet.EvaluateFormula(formula, options))
		if !reflect.DeepEqual(actual, observed.Values[i]) {
			t.Errorf("%s: Go %v, TypeScript %v", formula, actual, observed.Values[i])
		}
	}
	set := func(ref, formula string) {
		t.Helper()
		if err := sheet.SetFormula(ref, formula, options); err != nil {
			t.Fatal(err)
		}
	}
	value := func() any {
		t.Helper()
		result, err := sheet.GetValue("E1")
		if err != nil {
			t.Fatal(err)
		}
		return comparableValue(t, result)
	}
	set("D1", "=SUM(A1:A3)")
	set("E1", "=D1*2")
	transitions := []any{value()}
	set("A1", "=E1")
	transitions = append(transitions, value())
	if err := sheet.Clear("A1", options); err != nil {
		t.Fatal(err)
	}
	transitions = append(transitions, value())
	if !reflect.DeepEqual(transitions, observed.Transitions) {
		t.Fatalf("Go transition values %v, TypeScript %v", transitions, observed.Transitions)
	}
}

func comparableValue(t *testing.T, value Value) any {
	t.Helper()
	data, err := json.Marshal(value)
	if err != nil {
		t.Fatal(err)
	}
	var decoded any
	if err := json.Unmarshal(data, &decoded); err != nil {
		t.Fatal(err)
	}
	return decoded
}
