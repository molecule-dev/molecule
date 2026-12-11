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

var sleepPeekFixtures = []struct {
	script string
	want   *LeadingSleep
}{
	{"sleep 120; tail -c 3000 /tmp/go-run.log", &LeadingSleep{120, "tail -c 3000 /tmp/go-run.log"}},
	{"/bin/sleep 45 15; tail -30 /tmp/go-run.log", &LeadingSleep{60, "tail -30 /tmp/go-run.log"}},
	{"  sleep 1m\n tail go-output.log", &LeadingSleep{60, "tail go-output.log"}},
	{"sleep 4.75 0.5 && head go-output.log; tail go-output.log", &LeadingSleep{5.25, "head go-output.log; tail go-output.log"}},
	{"sleep 1h 15m", &LeadingSleep{4500, ""}},
	{"sleep 6 & tail go-output.log", &LeadingSleep{6, "tail go-output.log"}},
	{"sleep 3; curl localhost:4000/health", nil},
	{"cd /go-project && sleep 20", nil},
	{"grep -n 'sleep 60' go-output.log", nil},
	{"sleep 1w; tail go-output.log", nil},
	{"sleep 60 | tail go-output.log", nil},
	{"sleep 60 || tail go-output.log", nil},
}

func TestLeadingSleepPeekFindsOnlyAnInitialLiteralSleep(t *testing.T) {
	for index, fixture := range sleepPeekFixtures {
		if got := LeadingSleepPeek(fixture.script); !reflect.DeepEqual(got, fixture.want) {
			t.Errorf("sleep inspection disagreed on fixture %d", index+1)
		}
	}
	for _, script := range []string{
		`! sleep 20`,
		`(sleep 20)`,
		`GO_MARKER=1 sleep 20`,
		`sleep 20 > go-output.log`,
		`sleep "$(printf 20)"; tail go-output.log`,
		`sleep 20 && tail '`,
	} {
		if LeadingSleepPeek(script) != nil {
			t.Error("sleep inspection accepted a compound or effectful statement")
		}
	}
}

func TestPublishedLeadingSleepPeekMatchesGo(t *testing.T) {
	fixture := os.Getenv("MOLECULE_TEST_GO_AI_TOOLS_NODE_DIR")
	if fixture == "" {
		t.Skip("requires the published Molecule AI tools fixture")
	}
	if !filepath.IsAbs(fixture) {
		t.Fatal("configure the absolute published AI tools fixture path")
	}
	const script = `
import {readFileSync} from 'node:fs';
import {leadingSleepPeek} from '@molecule/api-ai-tools';
const commands=JSON.parse(readFileSync(0,'utf8'));
process.stdout.write(JSON.stringify(commands.map(leadingSleepPeek)));
`
	commands := make([]string, len(sleepPeekFixtures))
	for index, input := range sleepPeekFixtures {
		commands[index] = input.script
	}
	payload, err := json.Marshal(commands)
	if err != nil {
		t.Fatal(err)
	}
	command := exec.CommandContext(t.Context(), "node", "--input-type=module", "--eval", script)
	command.Dir = fixture
	command.Env = []string{"PATH=" + os.Getenv("PATH")}
	command.Stdin = bytes.NewReader(payload)
	output, err := command.Output()
	var published []*LeadingSleep
	if err != nil || json.Unmarshal(output, &published) != nil || len(published) != len(commands) {
		t.Fatal("the published sleep inspector did not report every fixture")
	}
	for index, input := range commands {
		if got := LeadingSleepPeek(input); !reflect.DeepEqual(got, published[index]) {
			t.Errorf("sleep inspection fixture %d differed from the published classifier", index+1)
		}
	}
}
