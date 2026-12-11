package aitools

import (
	"bytes"
	"compress/gzip"
	"encoding/base64"
	"encoding/json"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
)

func TestCommandPlanTransitionsAndLimits(t *testing.T) {
	plan := NewCommandPlan([]PlannedCommand{{ID: "go-first", Command: "npx playwright test"}, {ID: "go-next", Command: "npx playwright test"}})
	command, err := CommandWithPlan("node go-launcher.cjs", plan)
	if err != nil {
		t.Fatal(err)
	}
	if read, valid := ParseCommandPlan("#!/bin/bash\n" + command); !valid || !reflect.DeepEqual(read, plan) {
		t.Fatal("the wrapper did not retain its two declared steps")
	}
	first, second := plan.Steps[0], plan.Steps[1]
	var log strings.Builder
	log.WriteString(first.StartMarker + "\ngo-first-result\n" + first.EndMarker + "\n")
	if state := CommandStepView(command, log.String()); state != (CommandStep{Complete: true}) {
		t.Fatal("a completed step remained eligible for diagnosis")
	}
	log.WriteString(second.StartMarker + "\n" + commandLogTruncated + "\ngo-second-result")
	if state := CommandStepView(command, log.String()); state != (CommandStep{
		Command: second.Command, Output: "go-second-result", Complete: false, StepKey: second.StartMarker,
	}) {
		t.Fatal("diagnostics included an earlier step or treated truncated output as complete")
	}
	if state := CommandStepView(command, second.StartMarker); state.Output != "" || state.StepKey != second.StartMarker {
		t.Fatal("a boundary at end-of-file changed its step identity")
	}
	fullLog := first.StartMarker + "\ngo-old\n" + first.EndMarker + "\n" + second.StartMarker + "\n" + strings.Repeat("x", 20_000) + "go-recent"
	bounded, err := ReadCommandPlanLog(plan, strings.NewReader(fullLog), len("go-recent\n"))
	if err != nil || bounded != second.StartMarker+"\n"+commandLogTruncated+"\ngo-recent\n" {
		t.Fatal("a bounded read lost the final boundary or retained earlier output")
	}
	alignedLog := strings.NewReader(second.StartMarker + "\n" + strings.Repeat("x", 8192))
	if bounded, err := ReadCommandPlanLog(plan, alignedLog, 4); err != nil || !strings.HasSuffix(bounded, "\nxxx\n") {
		t.Fatal("a final line ending on a read boundary was not terminated")
	}
	plan.Steps[0].EndMarker = "go-unexpected-marker"
	if _, err := CommandWithPlan("node go-launcher.cjs", plan); !errors.Is(err, ErrCommandPlan) {
		t.Fatal("the wrapper accepted a caller-defined marker")
	}
	var buffer bytes.Buffer
	writer := gzip.NewWriter(&buffer)
	if _, err := writer.Write(bytes.Repeat([]byte{' '}, commandPlanLimit+1)); err != nil {
		t.Fatal(err)
	}
	if err := writer.Close(); err != nil {
		t.Fatal(err)
	}
	for _, input := range []string{commandPlanHeader + "not-base64", commandPlanHeader + base64.StdEncoding.EncodeToString(buffer.Bytes())} {
		if _, valid := ParseCommandPlan(input); valid {
			t.Fatal("an invalid bounded descriptor could be used for classification")
		}
	}
}

func TestPublishedCommandPlansRoundTrip(t *testing.T) {
	directory := os.Getenv("MOLECULE_TEST_GO_AI_TOOLS_NODE_DIR")
	if directory == "" {
		t.Skip("requires the pinned published AI tools fixture")
	}
	if !filepath.IsAbs(directory) {
		t.Fatal("use an absolute path for the published AI tools fixture")
	}
	plan := NewCommandPlan([]PlannedCommand{{ID: "go-check", Command: "npx playwright test go-file.spec.ts"},
		{ID: "go-health", Command: "hurl --test go-health.hurl"}})
	command, err := CommandWithPlan("node go-launcher.cjs", plan)
	if err != nil {
		t.Fatal(err)
	}
	probe := exec.CommandContext(t.Context(), "node", "--input-type=module", "--eval", `
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {readFileSync} from 'node:fs';
import {commandPlan,commandWithPlan,commandStepView,createCommandPlan,logicalCommandText,commandPlanLogRead} from './node_modules/@molecule/api-ai-tools/dist/command-plan.js';
const packageInfo=JSON.parse(readFileSync('./node_modules/@molecule/api-ai-tools/package.json','utf8'));
assert.equal(packageInfo.version,'2.2.4');
const imported=readFileSync(0,'utf8');
const plan=commandPlan(imported);
assert.deepEqual(plan.steps.map(({id})=>id),['go-check','go-health']);
const [first,second]=plan.steps;
const log=[first.startMarker,'go-old',first.endMarker,second.startMarker,'__MOL_COMMAND_LOG_TRUNCATED__','go-current'].join('\n');
const fullLog=[first.startMarker,'go-old',first.endMarker,second.startMarker,'x'.repeat(20000)+'go-current'].join('\n');
const cut=spawnSync('awk',[commandPlanLogRead(plan,32)],{input:fullLog,encoding:'utf8',env:{LC_ALL:'C',PATH:process.env.PATH}});
assert.equal(cut.status,0);
const nodePlan=createCommandPlan([{id:'go-node',command:'npx playwright test --list'}]);
process.stdout.write(JSON.stringify({logical:logicalCommandText(imported),view:commandStepView(imported,log),
  wrapper:commandWithPlan('node go-node-launcher.cjs',nodePlan),bounded:cut.stdout}));
`)
	probe.Dir = directory
	probe.Env = []string{"PATH=" + os.Getenv("PATH")}
	probe.Stdin = strings.NewReader(command)
	output, err := probe.Output()
	var reference struct {
		Logical string
		View    CommandStep
		Wrapper string
		Bounded string
	}
	if err != nil || json.Unmarshal(output, &reference) != nil {
		t.Fatal("the published TypeScript command plan did not accept the Go descriptor")
	}
	first, second := plan.Steps[0], plan.Steps[1]
	log := strings.Join([]string{first.StartMarker, "go-old", first.EndMarker, second.StartMarker, commandLogTruncated, "go-current"}, "\n")
	if actual := CommandStepView(command, log); actual != reference.View || LogicalCommandText(command) != reference.Logical {
		t.Fatal("the Go and TypeScript command diagnostics diverged")
	}
	fullLog := strings.Join([]string{first.StartMarker, "go-old", first.EndMarker, second.StartMarker, strings.Repeat("x", 20_000) + "go-current"}, "\n")
	bounded, err := ReadCommandPlanLog(plan, strings.NewReader(fullLog), 32)
	if err != nil || bounded != reference.Bounded {
		t.Fatal("the Go and TypeScript bounded log readers retained different output")
	}
	if parsed, valid := ParseCommandPlan(reference.Wrapper); !valid || len(parsed.Steps) != 1 ||
		parsed.Steps[0].PlannedCommand != (PlannedCommand{ID: "go-node", Command: "npx playwright test --list"}) {
		t.Fatal("the Go reader did not accept the published TypeScript descriptor")
	}
}
