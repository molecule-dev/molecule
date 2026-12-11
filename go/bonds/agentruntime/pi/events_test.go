package pi

import (
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"strings"
	"testing"

	"github.com/molecule-dev/molecule/go/core/agentrun"
)

func TestPiJSONLCompletionMatchesPublishedEvents(t *testing.T) {
	const model = "openai/go-model"
	const text = "go-start\n\n\n\ngo-finish"
	stdout := strings.Join([]string{
		"\t ",
		`  {"type":"session"} `,
		`{"type":"message_end","message":{"role":"assistant","provider":"openai","model":"go-model","stopReason":"stop","usage":{"input":20,"output":11,"cacheRead":1},"content":[{"type":"text","text":"go-start"},{"type":"text","text":""},{"type":"text","text":42},{"type":"text","text":"go-finish"}]}}`,
		`{"type":"session"}`,
		`go-non-json-frame`,
		`{"type":"compaction_end","result":{"usage":{"input":2,"cacheWrite":3}}}`,
		`{"type":"auto_retry_end","success":false}`,
		`{"type":"auto_retry_end","success":true}`,
		`{"type":"agent_settled"}`,
	}, "\r\n") + "\r\n"
	const alternate = "openai/go-alternate"
	actual := summarize(stdout, model)
	usage := &agentrun.Usage{InputTokens: 22, OutputTokens: 11, CacheReadTokens: 1, CacheCreationTokens: 3}
	if !actual.Complete || actual.Text != text || !reflect.DeepEqual(actual.Usage, usage) || summarize(stdout, alternate).Complete {
		t.Fatal("Pi completion did not preserve the requested model, text, or usage")
	}
	aborted := summarize(strings.ReplaceAll(stdout, `"stopReason":"stop"`, `"stopReason":"aborted"`), model)
	if !aborted.Cancelled || aborted.Complete {
		t.Fatal("Pi event parsing lost the settled cancellation")
	}
	records := SplitJSONLRecords(stdout)
	if len(records) != 8 || records[0] != `  {"type":"session"} ` || len(SplitJSONLRecords("\r\n")) != 0 {
		t.Fatal("Pi JSONL framing lost the original record spacing")
	}
	t.Run("published", func(t *testing.T) {
		fixture := os.Getenv("MOLECULE_TEST_PI_RUNTIME_NODE_DIR")
		if fixture == "" {
			t.Skip("requires the pinned published Pi runtime fixture")
		}
		if !filepath.IsAbs(fixture) {
			t.Fatal("configure an absolute Pi runtime fixture path")
		}
		const script = `
import {readFileSync} from 'node:fs';
import {splitJsonlRecords,summarizePiEvents} from '@molecule/api-agent-runtime-pi';
const stdout=readFileSync(0,'utf8');
const records=splitJsonlRecords(stdout);
const {sawSessionHeader,settled,retryFailure,lastStopReason,lastText,usage,answeredBy}=summarizePiEvents(stdout);
const completed=sawSessionHeader&&settled&&retryFailure===undefined&&lastStopReason==='stop';
const aborted=summarizePiEvents(stdout.replaceAll('"stopReason":"stop"','"stopReason":"aborted"'));
process.stdout.write(JSON.stringify({records,text:lastText,usage,cancelled:aborted.settled&&aborted.lastStopReason==='aborted',completed:process.argv.slice(1).map(model=>completed&&answeredBy.every(answer=>answer===model))}));
`
		cmd := exec.CommandContext(t.Context(), "node", "--input-type=module", "--eval", script, model, alternate)
		cmd.Dir = fixture
		cmd.Env = []string{"PATH=" + os.Getenv("PATH")}
		cmd.Stdin = strings.NewReader(stdout)
		output, err := cmd.Output()
		var published struct {
			Records   []string
			Text      string
			Usage     *agentrun.Usage
			Completed []bool
			Cancelled bool
		}
		if err != nil || json.Unmarshal(output, &published) != nil || !reflect.DeepEqual(published.Records, records) ||
			published.Text != actual.Text || published.Cancelled != aborted.Cancelled || !reflect.DeepEqual(published.Usage, actual.Usage) ||
			!reflect.DeepEqual(published.Completed, []bool{true, false}) {
			t.Fatal("Pi stream framing or completion differed from the published runtime")
		}
	})
}
