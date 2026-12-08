package workflowengine

import (
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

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
	var decoded Definition
	if err := json.Unmarshal([]byte(`{"trigger":"go-start","steps":[{"type":"unexpected"}]}`), &decoded); !errors.Is(err, ErrDefinition) {
		t.Fatal("an unknown JSON step was accepted")
	}
}

type httpFixture struct {
	calls  *atomic.Int32
	secret string
}

func (stub *httpFixture) Do(context.Context, httpclient.Request) (httpclient.Response, error) {
	stub.calls.Add(1)
	return httpclient.Response{Status: 502, Body: []byte(stub.secret)}, errors.New(stub.secret)
}

func TestPortableSafeConditionSyntax(t *testing.T) {
	values := map[string]any{"count": 7, "list": []any{"go-one", 4}, "missing": nil, "address": map[string]any{"code": "go-a"}}
	table := map[string]bool{
		`$.count === 7 && ($.list[1] <= 4 || false)`:        true,
		`$.count == "7" && $.count !== '7'`:                 true,
		`$.list.length === 2 && $.list[0] > 'go-a'`:         true,
		`$.missing == undefined && $.missing !== undefined`: true,
		`$.address === $.address`:                           true,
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
