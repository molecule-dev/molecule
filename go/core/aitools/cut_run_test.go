package aitools

import (
	"bytes"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"
)

func TestCutRunRejectsPipedSuccessAndRequiresSafeDiagnosticText(t *testing.T) {
	const output = "Running 10 tests using 1 worker\n  2 passed\ngo-private-fixture"
	observation := RunObservation{Stdout: output, RunsTests: true, FilteredOutput: true, ExitCode: new(0),
		Elapsed: 4 * time.Second, ToolBudget: 30 * time.Second, CommandLimit: 4 * time.Second}
	cut := CommandCutRun(observation)
	if cut == nil || cut.StoppedBy != CommandTimeout || cut.ExitCode != nil || cut.Ran == nil || *cut.Ran != 2 ||
		cut.Total == nil || *cut.Total != 10 || cut.Doing != nil {
		t.Fatal("the pipeline obscured an incomplete run or reported unsafe diagnostics")
	}
	observation.Sanitize = func(text string) string { return strings.ReplaceAll(text, "go-private-fixture", "[redacted]") }
	if cut = CommandCutRun(observation); cut == nil || cut.Doing == nil || *cut.Doing != "[redacted]" {
		t.Fatal("the report did not use the configured output sanitizer")
	}
	observation.Sanitize = func(string) string { return "" }
	if cut = CommandCutRun(observation); cut == nil || cut.Doing != nil {
		t.Fatal("the report kept a diagnostic that its sanitizer removed")
	}
	observation.RawOutput = new("Running 10 tests using 1 worker\n  10 passed")
	if CommandCutRun(observation) != nil {
		t.Fatal("a completed runner summary was classified as interrupted")
	}
}

func TestPublishedCutRunEvidenceMatchesGo(t *testing.T) {
	fixture := os.Getenv("MOLECULE_TEST_GO_AI_TOOLS_NODE_DIR")
	if fixture == "" {
		t.Skip("requires the published Molecule AI tools fixture")
	}
	if !filepath.IsAbs(fixture) {
		t.Fatal("configure the absolute published AI tools fixture path")
	}
	type sample struct {
		Command, Stdout string
		ExitCode        int
		ElapsedMs       int
		BudgetSeconds   int
		LimitSeconds    int
		RunsTests       bool
		Filtered        bool
	}
	cases := []sample{
		{"npx playwright test", "Running 4 tests using 1 worker\n  4 passed", 0, 4100, 30, 0, true, false},
		{"timeout 4 npx playwright test | tail -10", "Running 10 tests using 1 worker\n  2 passed", 0, 4000, 30, 4, true, true},
		{"npx playwright test", " 1 passed", 124, 2500, 30, 0, true, false},
		{"npx playwright test", "Running 9 tests using 1 worker\n  4 passed", 143, 5600, 30, 0, true, false},
		{"timeout 3 hurl --test go-fixture.hurl | tail", "Success go-fixture.hurl\nSuccess go-fixture.hurl", 0, 3300, 0, 3, true, true},
		{"npx playwright test | head", "[5/17] go-fixture", 0, 8000, 8, 0, true, true},
		{"grep -A5 condition go-fixture.log | head", "Running 9 tests using 1 worker\n  4 passed", 0, 3300, 30, 0, false, true},
	}
	const script = `
import {readFileSync} from 'node:fs';
import {commandCutRun} from '@molecule/api-ai-tools';
const cases=JSON.parse(readFileSync(0,'utf8'));
process.stdout.write(JSON.stringify(cases.map(s=>commandCutRun(s.Command,{exitCode:s.ExitCode,stdout:s.Stdout},s.ElapsedMs,s.BudgetSeconds))));
`
	payload, err := json.Marshal(cases)
	if err != nil {
		t.Fatal(err)
	}
	command := exec.CommandContext(t.Context(), "node", "--input-type=module", "--eval", script)
	command.Dir = fixture
	command.Env = []string{"PATH=" + os.Getenv("PATH")}
	command.Stdin = bytes.NewReader(payload)
	output, err := command.Output()
	var published []*CutRun
	if err != nil || json.Unmarshal(output, &published) != nil || len(published) != len(cases) {
		t.Fatal("the published interruption classifier did not report every fixture")
	}
	for index, input := range cases {
		observation := RunObservation{Stdout: input.Stdout, ExitCode: &input.ExitCode, RunsTests: input.RunsTests, FilteredOutput: input.Filtered,
			Elapsed: time.Duration(input.ElapsedMs) * time.Millisecond, ToolBudget: time.Duration(input.BudgetSeconds) * time.Second,
			CommandLimit: time.Duration(input.LimitSeconds) * time.Second, Sanitize: func(text string) string { return text }}
		if got := CommandCutRun(observation); !reflect.DeepEqual(got, published[index]) {
			t.Fatalf("fixture %d had different interruption evidence", index+1)
		}
	}
}
