package formulaengine

import (
	"encoding/json"
	"errors"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"
)

type formulaCase struct {
	formula string
	want    string
}

var formulaCases = []formulaCase{
	{"=2^3^2", "512"}, {"=-2^2", "4"}, {"=-(2^2)", "-4"}, {"=-10%*200", "-20"},
	{"=2+3*4>=13", "true"}, {"=\"quote \"\"go\"\"\"", "\"quote \\\"go\\\"\""}, {"=1<\"1\"", "true"},
	{"=\"A\"=\"a\"", "true"}, {"=0.5e+2 + .25", "50.25"}, {"=A1:B3", "1"},
	{"=SUM(A3:A1,TRUE,\"ignored\")", "7"}, {"=AVERAGE(A1:A3)", "2"}, {"=AVG(A1:A3)", "2"},
	{"=MIN(A1:A3, FALSE)", "0"}, {"=MAX(A1:A3,TRUE)", "3"}, {"=COUNT(A1:A3, TRUE, \"5\")", "3"},
	{"=COUNTA(A1:A3,TRUE,\"\",E1)", "4"}, {"=COUNTIF(B1:B3,\"go-*\")", "2"}, {"=COUNTIF(A1:A3,\">=2\")", "2"},
	{"=SUMIF(A1:A3, \">=2\",C1:C3)", "50"}, {"=IF(A3>2,\"yes\",\"no\")", "\"yes\""},
	{"=IF(FALSE,\"yes\")", "false"}, {"=AND(TRUE,1,\"TRUE\")", "true"}, {"=OR(FALSE,0,1)", "true"},
	{"=NOT(TRUE)", "false"}, {"=IFS(A1>2,\"high\",A2=2,\"two\",TRUE,\"fallback\")", "\"two\""},
	{"=SWITCH(A2,1,\"one\",2,\"two\",\"fallback\")", "\"two\""}, {"=SWITCH(A3,1,\"one\",\"fallback\")", "\"fallback\""},
	{"=IFERROR(1/0,\"fallback\")", "\"fallback\""}, {"=ISERROR(1/0)", "true"}, {"=ISNUMBER(A2)", "true"},
	{"=ISBLANK(E1)", "true"}, {"=CONCAT(B1,\"=\",A1)", "\"go-first=1\""},
	{"=CONCATENATE(B1,\"=\",A1)", "\"go-first=1\""}, {"=LEFT(\"hello\",3)", "\"hel\""},
	{"=RIGHT(\"hello\",2)", "\"lo\""}, {"=MID(\"hello\",2,3)", "\"ell\""}, {"=LEN(\"go-🙂\")", "5"},
	{"=TRIM(\"  go   words   \")", "\"go words\""}, {"=UPPER(\"go\")", "\"GO\""}, {"=LOWER(\"GO\")", "\"go\""},
	{"=TRIM(\"\ufeff go \u00a0 words \ufeff\")", "\"go words\""}, {"=0+\"\ufeff 12 \ufeff\"", "12"},
	{"=0+\"0x20000000000000000\"", "36893488147419103000"}, {"=IF(\"\ufeffTRUE\ufeff\",1,0)", "1"},
	{"=UPPER(\"straße\")", "\"STRASSE\""}, {"=\"ß\"=\"ss\"", "true"}, {"=LOWER(\"ΟΣ\")", "\"ος\""},
	{"=SUBSTITUTE(\"a-b-c\",\"-\",\"_\",2)", "\"a-b_c\""}, {"=ROUND(-1.5)", "-1"}, {"=ROUND(157,-1)", "160"},
	{"=ABS(-7)", "7"}, {"=MOD(-3,2)", "1"}, {"=POWER(3,4)", "81"}, {"=SQRT(81)", "9"},
	{"=INT(-2.3)", "-3"}, {"=CEILING(7,3)", "9"}, {"=FLOOR(7,3)", "6"},
	{"=DATE(99,1,1)", "\"1999-01-01T00:00:00.000Z\""},
	{"=TODAY()", "\"2026-12-07T00:00:00.000Z\""}, {"=NOW()", "\"2026-12-07T19:08:07.000Z\""},
	{"=YEAR(DATE(2026,12,7))", "2026"}, {"=MONTH(DATE(2026,12,7))", "12"}, {"=DAY(DATE(2026,12,7))", "7"},
	{"=DATEDIFF(DATE(2024,2,29),DATE(2026,2,28),\"Y\")", "1"},
	{"=DATEDIF(DATE(2026,12,7),DATE(2026,12,8),\"MIN\")", "1440"},
	{"=#REF!+#DIV/0!", "{\"code\":\"#REF!\",\"type\":\"error\"}"},
	{"=1/0", "{\"code\":\"#DIV/0!\",\"type\":\"error\"}"},
	{"=SQRT(-1)", "{\"code\":\"#NUM!\",\"type\":\"error\"}"},
	{"=MYSTERY(1)", "{\"code\":\"#NAME?\",\"message\":\"Unknown function: MYSTERY\",\"type\":\"error\"}"},
}

var fixtureClock = func() time.Time { return time.Date(2026, 12, 7, 19, 8, 7, 0, time.UTC) }

func TestFormulaPublicErrorAndClockHelpers(t *testing.T) {
	first := Error(BadRef, "go-first")
	value, found := FirstError([]Value{Number(1), first, Error(Invalid, "go-later")})
	if !found || !value.IsError() || value != first || Number(1).IsError() {
		t.Fatal("error helpers did not preserve the first spreadsheet error")
	}
	if value, found := FirstError(nil); found || value.Kind() != Blank {
		t.Fatal("missing errors did not produce the empty value")
	}
	now := EvaluateBuiltinWithOptions("now", EvaluateOptions{Now: fixtureClock})
	if date, ok := now.Time(); !ok || !date.Equal(fixtureClock()) {
		t.Fatal("direct native builtins did not honor the caller clock")
	}
}

func newFixtureSheet(t *testing.T) *Sheet {
	t.Helper()
	sheet, err := NewSheet(SheetConfig{})
	if err != nil {
		t.Fatal(err)
	}
	for ref, value := range map[string]Value{
		"A1": Number(1), "A2": Number(2), "A3": Number(3), "B1": Text("go-first"),
		"B2": Text("GO-second"), "B3": Text("other"), "C1": Number(10), "C2": Number(20), "C3": Number(30),
	} {
		if err := sheet.SetValue(ref, value, EvaluateOptions{}); err != nil {
			t.Fatal(err)
		}
	}
	return sheet
}

func TestFormulaPublicEvaluation(t *testing.T) {
	sheet := newFixtureSheet(t)
	for _, test := range formulaCases {
		t.Run(test.formula, func(t *testing.T) {
			value := sheet.EvaluateFormula(test.formula, EvaluateOptions{Now: fixtureClock})
			got, err := json.Marshal(value)
			if err != nil || string(got) != test.want {
				t.Fatalf("got %s, want %s (%v)", got, test.want, err)
			}
		})
	}
}

func TestReferencesAndFormulaBudgets(t *testing.T) {
	reference, err := ParseReference("$xfd$42")
	if err != nil || reference != (Coord{Col: 16383, Row: 41}) || CoordKey(reference) != "16383,41" {
		t.Fatalf("absolute reference mapped to %+v (%v)", reference, err)
	}
	if text, err := FormatReference(reference); err != nil || text != "XFD42" {
		t.Fatalf("formatted reference %q (%v)", text, err)
	}
	node, err := ParseFormula("=SUM(B2:A1, $D$4)")
	if err != nil {
		t.Fatal(err)
	}
	refs, err := CollectReferences(node)
	want := []Coord{{0, 0}, {1, 0}, {0, 1}, {1, 1}, {3, 3}}
	if err != nil || !slices.Equal(refs, want) {
		t.Fatalf("collected references %+v (%v)", refs, err)
	}
	for _, malformed := range []string{"=$A$0", "=3%%", "=SUM(1,)", "=\"incomplete", "=#UNKNOWN", strings.Repeat("(", 129) + "1"} {
		if _, err := ParseFormula(malformed); err == nil {
			t.Errorf("malformed formula was accepted: %.35q", malformed)
		}
	}
	sheet := newFixtureSheet(t)
	value := sheet.EvaluateFormula("=SUM(A1:XFD1048576)", EvaluateOptions{})
	if value.ErrorCode() != BadNum {
		t.Fatal("oversized range exceeded the configured work budget")
	}
}

func TestSheetIncrementalRecomputeAndCycles(t *testing.T) {
	sheet, err := NewSheet(SheetConfig{NumCols: 8, NumRows: 8})
	if err != nil {
		t.Fatal(err)
	}
	opts := EvaluateOptions{}
	set := func(ref, formula string) {
		t.Helper()
		if err := sheet.SetFormula(ref, formula, opts); err != nil {
			t.Fatal(err)
		}
	}
	get := func(ref string) Value {
		t.Helper()
		value, err := sheet.GetValue(ref)
		if err != nil {
			t.Fatal(err)
		}
		return value
	}
	set("B1", "=SUM(A1:A2)")
	set("C1", "=B1*2")
	if err := sheet.SetValue("A2", Number(5), opts); err != nil || get("C1") != Number(10) {
		t.Fatalf("transitive recalculation failed: %v", err)
	}
	set("A1", "=C1")
	for _, ref := range []string{"A1", "B1", "C1"} {
		if get(ref).ErrorCode() != Cycle {
			t.Fatalf("circular dependency was missed for %s", ref)
		}
	}
	if err := sheet.Clear("A1", opts); err != nil || get("C1") != Number(10) {
		t.Fatalf("replacing the cyclic formula did not repair downstream values: %v", err)
	}
	set("B1", "=A2+I1")
	if get("B1").ErrorCode() != BadRef || get("C1").ErrorCode() != BadRef {
		t.Fatal("out-of-bounds reference did not propagate")
	}
	set("D1", "=SUM(")
	if text, exists, err := sheet.GetFormula("D1"); err != nil || !exists || text != "=SUM(" || get("D1").ErrorCode() != Invalid {
		t.Fatalf("invalid formula was not retained: %q %v %v", text, exists, err)
	}
	if _, err := sheet.GetValue("I1"); !errors.Is(err, ErrReference) {
		t.Fatalf("expected an invalid coordinate error, got %v", err)
	}
}

func TestSheetConcurrentAccessAndClock(t *testing.T) {
	sheet := newFixtureSheet(t)
	options := EvaluateOptions{Now: func() time.Time {
		// Reading the sheet from a clock callback must not deadlock.
		_, _ = sheet.GetValue("A1")
		return fixtureClock()
	}}
	var workers sync.WaitGroup
	for _, reference := range []string{"D1", "D2", "D3", "D4"} {
		workers.Go(func() {
			for range 40 {
				if err := sheet.SetFormula(reference, "=DAY(TODAY())+A1", options); err != nil {
					t.Error(err)
				}
				if value, err := sheet.GetValue(reference); err != nil || value != Number(8) {
					t.Errorf("invalid concurrent value %+v (%v)", value, err)
				}
			}
		})
	}
	workers.Wait()
	sheet.RecomputeAll(options)
}
