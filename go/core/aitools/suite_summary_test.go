package aitools

import (
	"bytes"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"testing"
)

func TestSuiteSummaryDistinguishesCompletedAndCutRuns(t *testing.T) {
	for _, test := range []struct {
		name, output string
		want         *SuiteSummary
	}{
		{"no tally", "Running 10 tests using 2 workers\nProgress 8 of 10", nil},
		{"partial Playwright", "Running 10 tests using 2 workers\n  1 failed\n  4 passed\n", &SuiteSummary{new(10), 5, false}},
		{"complete Playwright", "Running 5 tests using 1 worker\n  2 failed\n  1 interrupted\n  2 did not run\n", &SuiteSummary{new(5), 5, true}},
		{"restored tally", "Running 7 tests using 2 workers\n[run tally] 5 passed 1 flaky 1 skipped\n", &SuiteSummary{new(7), 7, true}},
		{"duplicate restored tally", "Running 7 tests using 2 workers\n   4 passed\n[run tally] 4 passed\n", &SuiteSummary{new(7), 4, false}},
		{"Vitest", " Tests  1 failed | 9 passed | 2 todo (12)\n", &SuiteSummary{new(12), 12, true}},
		{"Hurl", "Summary\nExecuted files: 3\nSucceeded files: 3\n", &SuiteSummary{Finished: true}},
	} {
		t.Run(test.name, func(t *testing.T) {
			if got := SummarizeSuite(test.output); !reflect.DeepEqual(got, test.want) || SuiteTally(test.output) != (test.want != nil) {
				t.Fatalf("summary = %+v, want %+v", got, test.want)
			}
		})
	}
	if SummarizeSuite("90000000000000000000000 passed") != nil {
		t.Fatal("an out-of-range tally was treated as a meaningful count")
	}
	if SuiteRunExitCode(new(0), "  1 failed", false) != nil || SuiteRunExitCode(new(0), "  1 passed", true) != nil ||
		*SuiteRunExitCode(new(1), "  1 failed", false) != 1 || *SuiteRunExitCode(new(0), "  1 passed", false) != 0 {
		t.Fatal("the verifier did not preserve uncertainty about the real suite exit code")
	}
}

func TestPublishedSuiteTallyMatchesGo(t *testing.T) {
	fixture := os.Getenv("MOLECULE_TEST_GO_AI_TOOLS_NODE_DIR")
	if fixture == "" {
		t.Skip("requires the published Molecule AI tools fixture")
	}
	if !filepath.IsAbs(fixture) {
		t.Fatal("configure the absolute published AI tools fixture path")
	}
	inputs := []string{
		"Running 19 tests using 1 worker\n  3 passed\n  2 skipped\n",
		"Running 2 tests using 1 worker\n  2 passed (1s)\n[run tally] 2 passed\n",
		"Running 139 tests using 1 worker\n[run tally] 36 passed 1 failed\n",
		"Running 2 tests using 1 worker\nRunning 4 tests using 2 workers\n  4 passed\n",
		" Tests  1 failed | 149 passed (151)\n",
		"Executed files: 17\nSucceeded files: 15\n",
		"a file name contained 2 failed, but no closing summary was printed",
	}
	const script = `
import {readFileSync} from 'node:fs';
import {suiteSummary,suiteTally,suiteRunExitCode} from '@molecule/api-ai-tools';
const cases=JSON.parse(readFileSync(0,'utf8'));
process.stdout.write(JSON.stringify(cases.map(output=>({summary:suiteSummary(output),tally:suiteTally(output),exit:suiteRunExitCode(0,output,false)}))));
`
	type result struct {
		Summary *SuiteSummary `json:"summary"`
		Tally   bool          `json:"tally"`
		Exit    *int          `json:"exit"`
	}
	payload, err := json.Marshal(inputs)
	if err != nil {
		t.Fatal(err)
	}
	command := exec.CommandContext(t.Context(), "node", "--input-type=module", "--eval", script)
	command.Dir = fixture
	command.Env = []string{"PATH=" + os.Getenv("PATH")}
	command.Stdin = bytes.NewReader(payload)
	output, err := command.Output()
	var published []result
	if err != nil || json.Unmarshal(output, &published) != nil || len(published) != len(inputs) {
		t.Fatal("the published suite tally did not report every fixture")
	}
	for i, input := range inputs {
		got := result{SummarizeSuite(input), SuiteTally(input), SuiteRunExitCode(new(0), input, false)}
		if !reflect.DeepEqual(got, published[i]) {
			t.Fatalf("fixture %d had different tally semantics", i+1)
		}
	}
}
