package aitools

import (
	"bytes"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"testing"
)

var commandClassificationFixtures = []struct {
	command string
	want    bool
}{
	{"npx playwright test --list 2>&1 | tail -5", true},
	{"npx --no-install playwright test --list", true},
	{"env GO_TEST=yes timeout 4s npx --yes playwright test --version", true},
	{"node ./node_modules/playwright/cli.js test --list", true},
	{"pnpm exec vitest list", true},
	{"hurl -h | head -2", true},
	{"npx playwright install chromium && npx playwright test --list", true},
	{"echo ready; cat <<'EOF'\nplaywright test\nEOF\nhurl --help", true},
	{"cat >/tmp/go-script <<'EOF'\nnpx playwright test --list\nEOF\necho written", false},
	{"grep -n playwright go-suite.md | head", false},
	{"hurl --version | head -2 && ./go-suite.sh | tail -5", false},
	{"npx playwright test --list && npx playwright test", false},
	{"npx playwright test --grep --list-failures", false},
	{"hurl -H go-fixture --test go-fixture.hurl", false},
}

func TestCommandRunsNoTestsParsesInvocationsWithoutExecutingThem(t *testing.T) {
	for index, fixture := range commandClassificationFixtures {
		if result := CommandRunsNoTests(fixture.command); result != fixture.want {
			t.Fatalf("misclassified verification command fixture %d", index+1)
		}
	}
	for _, command := range []string{
		"npx playwright test --grep --list",
		"npx playwright test -- --list",
		"npx playwright \"$GO_TEST_SUBCOMMAND\" --list",
		"echo $(npx playwright test) && hurl --version",
		"playwright() { ./go-suite.sh; }; playwright test --list",
		"playwright test --list |",
	} {
		if CommandRunsNoTests(command) {
			t.Fatal("the classifier treated an ambiguous or test-running command as purely informational")
		}
	}
}

func TestCommandRunsNoTestsRecognizesAwkBase64AndTestBracket(t *testing.T) {
	for _, cmd := range []string{
		`if [ -f playwright.config.ts ]; then npx playwright test --list; fi`,
		`npx playwright test --list | awk '{print $1}'`,
		`hurl --version | base64`,
	} {
		if !CommandRunsNoTests(cmd) {
			t.Errorf("expected informational command to be recognized: %q", cmd)
		}
	}
}

func TestPublishedInformationalCommandsMatchGo(t *testing.T) {
	fixture := os.Getenv("MOLECULE_TEST_GO_AI_TOOLS_NODE_DIR")
	if fixture == "" {
		t.Skip("requires the published Molecule AI tools fixture")
	}
	if !filepath.IsAbs(fixture) {
		t.Fatal("configure the absolute published AI tools fixture path")
	}
	const script = `
import {readFileSync} from 'node:fs';
import {commandRunsNoTests} from '@molecule/api-ai-tools';
const commands=JSON.parse(readFileSync(0,'utf8'));
process.stdout.write(JSON.stringify(commands.map(commandRunsNoTests)));
`
	commands := make([]string, len(commandClassificationFixtures))
	for index, input := range commandClassificationFixtures {
		commands[index] = input.command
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
	var published []bool
	if err != nil || json.Unmarshal(output, &published) != nil || len(published) != len(commands) {
		t.Fatal("the published runner classifier did not report every fixture")
	}
	for index, input := range commands {
		if got := CommandRunsNoTests(input); got != published[index] {
			t.Fatalf("fixture %d differed from the published runner classifier", index+1)
		}
	}
}
