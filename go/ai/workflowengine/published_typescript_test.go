package workflowengine

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/http/fetch"
)

type httpMetadata struct {
	Status     int    `json:"status"`
	StatusText string `json:"statusText"`
	Data       any    `json:"data"`
}

func TestWorkflowHTTPPreservesResponseMetadata(t *testing.T) {
	fixture := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/go-empty" {
			w.WriteHeader(http.StatusNoContent)
			return
		}
		conn, writer, err := http.NewResponseController(w).Hijack()
		if err != nil {
			t.Error("could not send the custom HTTP reason phrase")
			return
		}
		defer conn.Close()
		_, _ = writer.WriteString("HTTP/1.1 202 Go fixture accepted\r\nContent-Type: application/json\r\nContent-Length: 13\r\nConnection: close\r\n\r\n\"go-response\"")
		if err := writer.Flush(); err != nil {
			t.Error("could not send the workflow response")
		}
	}))
	t.Cleanup(fixture.Close)
	client, err := fetch.New(fetch.Config{RejectRedirects: true})
	if err != nil {
		t.Fatal(err)
	}
	engine, err := New(Options{HTTP: client, HTTPOrigins: []string{fixture.URL},
		Triggers: map[string]Trigger{"go-start": func(context.Context, map[string]any) (map[string]any, error) { return nil, nil }}})
	if err != nil {
		t.Fatal(err)
	}
	result := engine.Execute(t.Context(), Definition{Trigger: "go-start", Steps: []Step{
		HTTP{URL: fixture.URL + "/go-metadata", Output: "metadata"},
		HTTP{URL: fixture.URL + "/go-empty", Output: "empty"},
	}})
	encoded, err := json.Marshal(result.Context)
	var native map[string]httpMetadata
	if !result.OK || err != nil || json.Unmarshal(encoded, &native) != nil ||
		!reflect.DeepEqual(native, map[string]httpMetadata{
			"metadata": {http.StatusAccepted, "Go fixture accepted", "go-response"},
			"empty":    {http.StatusNoContent, "No Content", nil},
		}) {
		t.Fatal("workflow changed the response status text or empty body")
	}
	t.Run("published-fetch", func(t *testing.T) {
		reference := os.Getenv("MOLECULE_TEST_WORKFLOW_ENGINE_NODE_DIR")
		if reference == "" {
			t.Skip("requires the pinned published TypeScript workflow engine and Fetch bond")
		}
		if !filepath.IsAbs(reference) {
			t.Fatal("use an absolute path for the TypeScript workflow fixture")
		}
		const script = `
import { createWorkflowEngine } from '@molecule/api-ai-workflow-engine';
import { setClient } from '@molecule/api-http';
import { fetchClient } from '@molecule/api-http-fetch';
setClient(fetchClient);
const origin = process.argv[1];
const engine = createWorkflowEngine({triggers: {'go-start': async () => ({})}, actions: {}});
const result = await engine.execute({trigger: 'go-start', steps: [
  {type: 'http', url: origin + '/go-metadata', output: 'metadata'},
  {type: 'http', url: origin + '/go-empty', output: 'empty'},
]});
if (!result.ok) process.exitCode = 1;
process.stdout.write(JSON.stringify(result.context));
`
		ctx, cancel := context.WithTimeout(t.Context(), 15*time.Second)
		defer cancel()
		command := exec.CommandContext(ctx, "node", "--input-type=module", "--eval", script, fixture.URL)
		command.Dir = reference
		command.Env = []string{"PATH=" + os.Getenv("PATH")}
		output, err := command.Output()
		var published map[string]httpMetadata
		if err != nil || json.Unmarshal(output, &published) != nil || !reflect.DeepEqual(native, published) {
			t.Fatal("the published workflow engine returned different HTTP response metadata")
		}
	})
}

func TestWorkflowConditionComparisonsMatchPublishedEngine(t *testing.T) {
	reference := os.Getenv("MOLECULE_TEST_WORKFLOW_ENGINE_NODE_DIR")
	if reference == "" {
		t.Skip("requires the pinned published TypeScript workflow engine")
	}
	values := map[string]any{
		"empty": []any{}, "one": []any{"go-one"}, "objectLabel": []any{"[object Object]"},
		"entry": map[string]any{"": "go-unlabelled"}, "radix": "\uFEFF0x1a", "count": 26,
	}
	expressions := []string{
		`$.empty == ''`, `$.empty == 0`, `$.empty == '0'`, `$.empty == false`, `$.empty === ''`,
		`$.objectLabel != $.entry`, `$.entry[''] == 'go-unlabelled'`, `$.one > 'go-a'`,
		`$.count == $.radix`, `26 == '0o32'`, `26 == '0b11010'`, `0 == '+0x0'`, `'Inf' > 100`,
		"'\U00010000' < '\uE000'",
	}
	input, err := json.Marshal(values)
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(t.Context(), 15*time.Second)
	defer cancel()
	const script = `
import {safeEvaluateCondition} from '@molecule/api-ai-workflow-engine';
const [input,...expressions]=process.argv.slice(1);
const context=JSON.parse(input);
process.stdout.write(JSON.stringify(expressions.map(expression=>safeEvaluateCondition(expression,context))));`
	args := append([]string{"--input-type=module", "--eval", script, string(input)}, expressions...)
	command := exec.CommandContext(ctx, "node", args...)
	command.Dir = reference
	command.Env = []string{"PATH=" + os.Getenv("PATH")}
	output, err := command.Output()
	var published []bool
	if err != nil || json.Unmarshal(output, &published) != nil || len(published) != len(expressions) {
		t.Fatal("the published workflow evaluator did not return every comparison")
	}
	for index, expression := range expressions {
		if SafeEvaluateCondition(expression, values) != published[index] {
			t.Errorf("the workflow condition returned a different published result for %q", expression)
		}
	}
}
