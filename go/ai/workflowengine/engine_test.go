package workflowengine

import (
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/ai/opencompat"
	"github.com/molecule-dev/molecule/go/bonds/http/nethttp"
	"github.com/molecule-dev/molecule/go/core/ai"
	"github.com/molecule-dev/molecule/go/core/httpclient"
	"github.com/molecule-dev/molecule/go/infrastructure/bond"
)

type chatFixture struct {
	t *testing.T
}

func (chatFixture) Name() string { return "go-workflow-fixture" }

func (fixture chatFixture) Chat(_ context.Context, request ai.Chat, emit ai.Emit) error {
	if len(request.Messages) != 1 || request.Messages[0].Role != ai.User || request.Messages[0].Text == nil ||
		*request.Messages[0].Text != "summarize go-response for go-cedar" {
		fixture.t.Error("workflow prompt did not interpolate bonded HTTP data")
		return errors.New("unexpected input")
	}
	for _, event := range []ai.Event{{Type: "text", Content: "go-"}, {Type: "text", Content: "summary"}, {Type: "done"}} {
		if err := emit(event); err != nil {
			return err
		}
	}
	return nil
}

func TestWorkflowRoundTripWithScopedHTTPAndAI(t *testing.T) {
	secret := rand.Text()
	stub := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var input struct{ Value string }
		if r.Method != http.MethodPost || r.URL.Path != "/go-flow/go-cedar" || r.Header.Get("X-Fixture") != "go-cedar" ||
			r.URL.Query().Get("sample") != "7" || json.NewDecoder(r.Body).Decode(&input) != nil || input.Value != "item go-cedar" {
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("Set-Cookie", secret)
		w.Header().Set("X-Fixture", "go-returned")
		w.Write([]byte(`{"sample":"go-response"}`))
	}))
	defer stub.Close()
	client, err := nethttp.New(nethttp.Config{RejectRedirects: true})
	if err != nil {
		t.Fatal(err)
	}
	registry := new(bond.Registry)
	if err := bond.Register[httpclient.Client](registry, httpclient.Category, client); err != nil {
		t.Fatal(err)
	}
	if err := bond.Register[ai.Provider](registry, ai.Category, chatFixture{t}); err != nil {
		t.Fatal(err)
	}
	engine, err := New(Options{Registry: registry, HTTPOrigins: []string{stub.URL}, Triggers: map[string]Trigger{
		"go-start": func(_ context.Context, values map[string]any) (map[string]any, error) {
			values["seed"].(map[string]any)["count"] = 7
			return map[string]any{"payload": map[string]any{"name": "go-cedar"}}, nil
		},
	}, Actions: map[string]Handler{"go-format": func(_ context.Context, values map[string]any) (any, error) {
		if values["name"] != "go-cedar" {
			return nil, errors.New("fixture was not resolved")
		}
		return map[string]any{"value": "item " + values["name"].(string)}, nil
	}}})
	if err != nil {
		t.Fatal(err)
	}
	definition := Definition{Trigger: "go-start", TriggerInput: map[string]any{"seed": map[string]any{"count": 1}}, Steps: []Step{
		Condition{Expression: `$.seed.count >= 7 && $.payload['name'] === 'go-cedar'`},
		Action{Name: "go-format", Params: map[string]any{"name": `${$.payload.name}`}, Output: "action.result"},
		Delay{Milliseconds: 1},
		HTTP{Method: "POST", URL: stub.URL + `/go-flow/${$.payload.name}`, Headers: map[string]string{"X-Fixture": `${$.payload.name}`},
			Params: map[string]any{"sample": 7}, Body: map[string]any{"value": `${$.action.result.value}`}, Output: "http"},
		AIPrompt{Prompt: `summarize ${$.http.data.sample} for ${$.payload.name}`, Output: "answer"},
	}}
	encoded, err := json.Marshal(definition)
	if err != nil {
		t.Fatal(err)
	}
	var decoded Definition
	if err := json.Unmarshal(encoded, &decoded); err != nil {
		t.Fatal(err)
	}
	result := engine.Execute(t.Context(), decoded)
	if !result.OK || len(result.Trace) != 5 || result.Context["answer"] != "go-summary" ||
		definition.TriggerInput["seed"].(map[string]any)["count"] != 1 {
		t.Fatalf("workflow did not complete without modifying its input: %v", result.Trace)
	}
	for i, trace := range result.Trace {
		if trace.Index != i || trace.Outcome != Executed || trace.Type != kindOf(definition.Steps[i]) {
			t.Fatalf("unexpected workflow trace: %v", trace)
		}
	}
	response, _ := result.Context["http"].(map[string]any)
	headers, _ := response["headers"].(map[string]any)
	if headers["set-cookie"] != nil || headers["x-fixture"] != "go-returned" || response["status"] != json.Number("200") {
		t.Fatal("HTTP workflow response metadata did not preserve its safe public shape")
	}
}

func TestWorkflowFailsClosedAndStopsAtFirstError(t *testing.T) {
	var calls atomic.Int32
	privateFixture := rand.Text()
	handler := &httpFixture{calls: &calls, secret: privateFixture}
	engine, err := New(Options{HTTP: handler, HTTPOrigins: []string{"https://go-approved.example"},
		Triggers: map[string]Trigger{"go-start": func(context.Context, map[string]any) (map[string]any, error) { return nil, nil }},
		Actions:  map[string]Handler{"go-done": func(context.Context, map[string]any) (any, error) { calls.Add(1); return nil, nil }}})
	if err != nil {
		t.Fatal(err)
	}
	for _, step := range []Step{
		HTTP{URL: "https://go-unapproved.example/"},
		HTTP{URL: "https://go-approved.example/", Headers: map[string]string{"Host": "go-unapproved.example"}},
		HTTP{URL: "https://go-approved.example/", Output: "payload.constructor.value"},
		Action{Name: "go-missing"}, AIPrompt{Prompt: "go-input", Output: "answer"}, (*Delay)(nil),
	} {
		run := engine.Execute(t.Context(), Definition{Trigger: "go-start", Steps: []Step{step, Action{Name: "go-done"}}})
		if run.OK || len(run.Trace) != 1 || run.Trace[0].Outcome != Errored || calls.Load() != 0 {
			t.Fatalf("invalid workflow step performed a side effect: %v", run.Trace)
		}
	}
	if run := engine.Execute(t.Context(), Definition{Trigger: "go-start", Steps: []Step{Condition{Expression: "false"}, Action{Name: "go-done"}}}); !run.OK || len(run.Trace) != 1 || run.Trace[0].Outcome != Skipped || calls.Load() != 0 {
		t.Fatalf("a false condition did not short-circuit the workflow: %v", run.Trace)
	}
	if run := engine.Execute(t.Context(), Definition{Trigger: "go-start", Steps: []Step{HTTP{URL: "https://go-approved.example/"}}}); run.OK || len(run.Trace) != 1 || run.Trace[0].Error != "HTTP provider returned status 502" || calls.Load() != 1 {
		t.Fatal("the outbound error was not sanitized and classified")
	}
	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Millisecond)
	defer cancel()
	if run := engine.Execute(ctx, Definition{Trigger: "go-start", Steps: []Step{Delay{Milliseconds: 5000}, Action{Name: "go-done"}}}); run.OK || run.Trace[0].Error != context.DeadlineExceeded.Error() || calls.Load() != 1 {
		t.Fatal("the delay did not respect cancellation")
	}
	for _, payload := range []string{`{"trigger":"go-start","steps":[{"type":"unexpected"}]}`, `{"trigger":"go-start"}`, `{"trigger":"go-start","steps":null}`} {
		var decoded Definition
		if err := json.Unmarshal([]byte(payload), &decoded); !errors.Is(err, ErrDefinition) {
			t.Fatal("an unknown step or a missing JSON workflow was accepted")
		}
	}
}

type httpFixture struct {
	calls  *atomic.Int32
	secret string
}

func TestWorkflowTemplateBudgetStopsBeforeActionsAndIO(t *testing.T) {
	var calls atomic.Int32
	transport := &httpFixture{calls: &calls}
	engine, err := New(Options{HTTP: transport, HTTPOrigins: []string{"https://go-approved.example"},
		Triggers: map[string]Trigger{"go-start": func(context.Context, map[string]any) (map[string]any, error) {
			return map[string]any{"description": strings.Repeat("Go fixture. ", 6000)}, nil
		}},
		Actions: map[string]Handler{"go-record": func(_ context.Context, params map[string]any) (any, error) {
			calls.Add(1)
			return params["message"], nil
		}},
	})
	if err != nil {
		t.Fatal(err)
	}
	const template = "${$.description}"
	xl := strings.Repeat(template, 20)
	for _, step := range []Step{
		Action{Name: "go-record", Params: map[string]any{"nested": []any{xl}}},
		HTTP{URL: "https://go-approved.example/", Body: map[string]any{"text": xl}},
		AIPrompt{Prompt: xl, Output: "answer"},
	} {
		result := engine.Execute(t.Context(), Definition{Trigger: "go-start", Steps: []Step{step}})
		if result.OK || len(result.Trace) != 1 || result.Trace[0].Error != ErrDefinition.Error() || calls.Load() != 0 {
			t.Fatal("oversized templates should fail before invoking an action or provider")
		}
	}
	result := engine.Execute(t.Context(), Definition{Trigger: "go-start", Steps: []Step{
		Action{Name: "go-record", Params: map[string]any{"message": "Review " + template}, Output: "summary"},
	}})
	summary, _ := result.Context["summary"].(string)
	if !result.OK || calls.Load() != 1 || !strings.HasPrefix(summary, "Review Go fixture. ") {
		t.Fatal("the workflow did not render an ordinary template within its budget")
	}
}

func TestWorkflowContextBudgetPreservesCommittedStepOutputs(t *testing.T) {
	chunk := strings.Repeat("g", maxPayload*3/5)
	var triggerData map[string]any
	var laterCalls int
	engine, err := New(Options{
		Triggers: map[string]Trigger{
			"go-start": func(_ context.Context, values map[string]any) (map[string]any, error) {
				triggerData = values
				values["phase"] = "go-mutated"
				return nil, nil
			},
			"go-oversized": func(_ context.Context, values map[string]any) (map[string]any, error) {
				values["go-first"] = chunk
				return map[string]any{"go-second": chunk}, nil
			},
		},
		Actions: map[string]Handler{
			"go-chunk": func(context.Context, map[string]any) (any, error) { return chunk, nil },
			"go-later": func(context.Context, map[string]any) (any, error) { laterCalls++; return nil, nil },
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	input := map[string]any{"phase": "go-original", "record": map[string]any{"second": "go-existing"}}
	result := engine.Execute(t.Context(), Definition{Trigger: "go-start", TriggerInput: input,
		Steps: []Step{Action{Name: "go-chunk", Output: "record.first"}, Action{Name: "go-chunk", Output: "record.second"}, Action{Name: "go-later"}}})
	triggerData["phase"] = "go-retained-reference"
	record, _ := result.Context["record"].(map[string]any)
	if result.OK || laterCalls != 0 || len(result.Trace) != 2 || result.Trace[0].Outcome != Executed || result.Trace[1].Outcome != Errored ||
		result.Trace[1].Error != "workflow context exceeds the size limit" || record["first"] != chunk || record["second"] != "go-existing" ||
		result.Context["phase"] != "go-mutated" || input["phase"] != "go-original" {
		t.Fatal("a failed output changed the last valid context or leaked the trigger's reference")
	}
	result = engine.Execute(t.Context(), Definition{Trigger: "go-oversized", TriggerInput: input, Steps: []Step{Action{Name: "go-later"}}})
	if result.OK || laterCalls != 0 || len(result.Trace) != 1 || result.Trace[0].Error != "invalid trigger output" ||
		result.Context["phase"] != "go-original" || len(result.Context) != len(input) {
		t.Fatal("an oversized trigger mutation escaped into the workflow context")
	}
}

func TestWorkflowOpenAILive(t *testing.T) {
	if os.Getenv("MOLECULE_TEST_AI_COMPOSITION") != "1" || os.Getenv("OPENAI_API_KEY") == "" {
		t.Skip("live workflow verification requires an opted-in OpenAI credential")
	}
	provider, err := opencompat.New(opencompat.Config{Name: "openai", Endpoint: "https://api.openai.com/v1/chat/completions",
		DefaultModel: "gpt-4.1-mini", APIKey: os.Getenv("OPENAI_API_KEY")})
	if err != nil {
		t.Fatal("could not initialize the OpenAI workflow bond")
	}
	registry := new(bond.Registry)
	if err := bond.Register[ai.Provider](registry, ai.Category, provider); err != nil {
		t.Fatal(err)
	}
	engine, err := New(Options{Registry: registry,
		Triggers: map[string]Trigger{"go-start": func(context.Context, map[string]any) (map[string]any, error) {
			return map[string]any{"subject": "a blue ceramic mug"}, nil
		}},
		Actions: map[string]Handler{"go-capture": func(_ context.Context, params map[string]any) (any, error) {
			value, _ := params["caption"].(string)
			return strings.Contains(strings.ToLower(value), "mug"), nil
		}},
	})
	if err != nil {
		t.Fatal(err)
	}
	run := engine.Execute(t.Context(), Definition{Trigger: "go-start", Steps: []Step{
		Condition{Expression: "$.subject === 'a blue ceramic mug'"},
		AIPrompt{Prompt: "Write a short caption for ${$.subject}. The caption must include the word mug.", Output: "review.result"},
		Action{Name: "go-capture", Params: map[string]any{"caption": "${$.review.result}"}, Output: "recorded"},
	}})
	if !run.OK || len(run.Trace) != 3 || run.Trace[0].Outcome != Executed || run.Trace[1].Outcome != Executed ||
		run.Trace[2].Outcome != Executed || run.Context["recorded"] != true {
		t.Fatalf("live workflow contract failed: trace=%v captured=%t", run.Trace, run.Context["recorded"] == true)
	}
}

func (stub *httpFixture) Do(context.Context, httpclient.Request) (httpclient.Response, error) {
	stub.calls.Add(1)
	return httpclient.Response{Status: 502, Body: []byte(stub.secret)}, errors.New(stub.secret)
}

func TestPortableSafeConditionSyntax(t *testing.T) {
	values := map[string]any{"count": 7, "list": []any{"go-one", 4}, "missing": nil, "address": map[string]any{"code": "go-a", "": "go-blank"},
		"empty": []any{}, "objectLabel": []any{"[object Object]"}}
	table := map[string]bool{
		`$.count === 7 && ($.list[1] <= 4 || false)`:        true,
		`$.count == "7" && $.count !== '7'`:                 true,
		`$.list.length === 2 && $.list[0] > 'go-a'`:         true,
		`$.missing == undefined && $.missing !== undefined`: true,
		`$.address === $.address`:                           true,
		`$.address[''] == 'go-blank'`:                       true,
		`$.empty == '' && $.empty == 0 && $.empty != '0'`:   true,
		`$.objectLabel != $.address`:                        true,
		`7 == '0b111'`:                                      true,
		`'Inf' > 100`:                                       false,
		`7 == '0x7' && $.list > 'go-a'`:                     true,
		"'\U00010000' < '\uE000'":                           true,
		`!$.unknown && -$.list[1] === -4`:                   true,
		`$.constructor.value`:                               false,
		`$.list.length()`:                                   false,
		`$.count = 8`:                                       false,
		`false && ($.count === 'unfinished'`:                false,
		strings.Repeat("!", 514) + "true":                   false,
	}
	for expression, want := range table {
		if got := SafeEvaluateCondition(expression, values); got != want {
			t.Errorf("condition %q returned %v, expected %v", expression, got, want)
		}
	}
}

func TestWorkflowCustomEvaluatorTriggersAndTemplates(t *testing.T) {
	// Custom Evaluator override.
	customEvalCalled := false
	engine, err := New(Options{
		Evaluator: func(expr string, ctx map[string]any) bool {
			customEvalCalled = true
			return expr == "custom-ok" && ctx["flag"] == true
		},
		Triggers: map[string]Trigger{
			"ok": func(_ context.Context, _ map[string]any) (map[string]any, error) {
				return map[string]any{
					"flag":  true,
					"title": "hello",
					"rows":  []any{"first", nil, "third"},
				}, nil
			},
			"fail": func(_ context.Context, values map[string]any) (map[string]any, error) {
				values["mutated"] = "before-error"
				return nil, errors.New("trigger failed")
			},
		},
		Actions: map[string]Handler{
			"capture": func(_ context.Context, params map[string]any) (any, error) {
				return params, nil
			},
		},
	})
	if err != nil {
		t.Fatal(err)
	}

	// Custom evaluator + template edge cases (string .length is "", array .length is "3",
	// indexed elements including nil -> "", missing -> "", nested arrays/maps).
	run := engine.Execute(t.Context(), Definition{
		Trigger: "ok",
		Steps: []Step{
			Condition{Expression: "custom-ok"},
			Action{
				Name: "capture",
				Params: map[string]any{
					"strLen":  "${$.title.length}",
					"arrLen":  "${$.rows.length}",
					"row0":    "${$.rows.0}",
					"row1":    "${$.rows.1}",
					"missing": "${$.does.not.exist}",
					"nested":  []any{"a-${$.rows.2}", map[string]any{"k": "${$.title}"}},
				},
				Output: "captured",
			},
		},
	})
	if !run.OK || !customEvalCalled || len(run.Trace) != 2 {
		t.Fatalf("custom evaluator or template run failed: ok=%v called=%v trace=%+v", run.OK, customEvalCalled, run.Trace)
	}
	captured, _ := run.Context["captured"].(map[string]any)
	if captured["strLen"] != "" || captured["arrLen"] != "3" || captured["row0"] != "first" ||
		captured["row1"] != "" || captured["missing"] != "" {
		t.Fatalf("unexpected template resolution values: %+v", captured)
	}
	nested, _ := captured["nested"].([]any)
	nestedMap, _ := nested[1].(map[string]any)
	if len(nested) != 2 || nested[0] != "a-third" || nestedMap["k"] != "hello" {
		t.Fatalf("nested template resolution failed: %+v", nested)
	}

	// Unknown trigger produces index -1 and Errored trace.
	unknown := engine.Execute(t.Context(), Definition{Trigger: "missing-trigger"})
	if unknown.OK || len(unknown.Trace) != 1 || unknown.Trace[0].Index != -1 || unknown.Trace[0].Outcome != Errored {
		t.Fatalf("unknown trigger did not report index -1 error: %+v", unknown)
	}

	// Failing trigger preserves pre-error mutations on the run context without mutating TriggerInput.
	input := map[string]any{"initial": "seed"}
	failed := engine.Execute(t.Context(), Definition{Trigger: "fail", TriggerInput: input, Steps: []Step{Action{Name: "capture"}}})
	if failed.OK || len(failed.Trace) != 1 || failed.Trace[0].Index != -1 || failed.Trace[0].Outcome != Errored ||
		failed.Context["mutated"] != "before-error" || input["mutated"] != nil {
		t.Fatalf("failing trigger did not isolate or preserve context properly: run=%+v input=%+v", failed, input)
	}
}

func TestWorkflowHTTPAndOptionValidation(t *testing.T) {
	// New(Options) validation errors.
	for name, opts := range map[string]Options{
		"negative timeout":  {RunTimeout: -time.Second},
		"negative maxDelay": {MaxDelay: -time.Second},
		"origin with path":  {HTTPOrigins: []string{"https://approved.example/path"}},
		"origin with query": {HTTPOrigins: []string{"https://approved.example?a=1"}},
		"origin with user":  {HTTPOrigins: []string{"https://user@approved.example"}},
		"non-http scheme":   {HTTPOrigins: []string{"ftp://approved.example"}},
	} {
		if _, err := New(opts); !errors.Is(err, ErrDefinition) {
			t.Errorf("%s: expected ErrDefinition, got %v", name, err)
		}
	}

	// HTTP stub verifying default GET, query params, plain-text response, and malformed JSON error.
	stub := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/text":
			if r.Method != http.MethodGet || r.URL.Query().Get("q") != "go" {
				w.WriteHeader(http.StatusBadRequest)
				return
			}
			w.Header().Set("Content-Type", "text/plain")
			_, _ = w.Write([]byte("plain-body"))
		case "/bad-json":
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte("{not-json"))
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer stub.Close()

	client, err := nethttp.New(nethttp.Config{RejectRedirects: true})
	if err != nil {
		t.Fatal(err)
	}
	engine, err := New(Options{
		HTTP:        client,
		HTTPOrigins: []string{stub.URL},
		Triggers: map[string]Trigger{
			"start": func(context.Context, map[string]any) (map[string]any, error) {
				return map[string]any{"term": "go"}, nil
			},
		},
	})
	if err != nil {
		t.Fatal(err)
	}

	textRun := engine.Execute(t.Context(), Definition{
		Trigger: "start",
		Steps: []Step{
			HTTP{URL: stub.URL + "/text", Params: map[string]any{"q": "${$.term}"}, Output: "resp"},
		},
	})
	resp, _ := textRun.Context["resp"].(map[string]any)
	if !textRun.OK || resp["data"] != "plain-body" || resp["status"] != json.Number("200") {
		t.Fatalf("HTTP default GET with plain-text body failed: %+v", textRun)
	}

	badJSONRun := engine.Execute(t.Context(), Definition{
		Trigger: "start",
		Steps: []Step{
			HTTP{URL: stub.URL + "/bad-json", Output: "resp"},
		},
	})
	if badJSONRun.OK || len(badJSONRun.Trace) != 1 || badJSONRun.Trace[0].Outcome != Errored {
		t.Fatalf("HTTP invalid JSON response did not fail step: %+v", badJSONRun)
	}
}
