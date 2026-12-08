package conformance_test

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/aidecisions/interndecision"
	"github.com/molecule-dev/molecule/go/bonds/aidecisions/jeff"
	"github.com/molecule-dev/molecule/go/bonds/aidecisions/jev"
	"github.com/molecule-dev/molecule/go/bonds/aidecisions/kev"
	"github.com/molecule-dev/molecule/go/bonds/aidecisions/laya"
	"github.com/molecule-dev/molecule/go/bonds/aidecisions/liquidd1"
	"github.com/molecule-dev/molecule/go/core/aidecisions"
	"github.com/molecule-dev/molecule/go/core/secrets"
	"github.com/molecule-dev/molecule/go/infrastructure/bond"
)

type protocolFixture struct {
	name, route, model, imagePrefix string
	new                             func(string) aidecisions.Provider
}

func protocols() []protocolFixture {
	return []protocolFixture{
		{"jev", "/v1/systemone", "jev-latest", "", func(base string) aidecisions.Provider {
			return jev.New(jev.Config{BaseURL: base, APIKey: "go-fixture-credential"})
		}},
		{"laya", "/v1/systemone", "", "", func(base string) aidecisions.Provider {
			return laya.New(laya.Config{BaseURL: base, APIKey: "go-fixture-credential"})
		}},
		{"kev", "/v1/systemone", "kev-latest", "", func(base string) aidecisions.Provider {
			return kev.New(kev.Config{Connection: kev.Connection{BaseURL: base, APIKey: "go-fixture-credential"}})
		}},
		{"jeff", "/v1/systemone", "jeff-latest", `"data:image/png;base64,`, func(base string) aidecisions.Provider {
			return jeff.New(jeff.Config{Connection: jeff.Connection{BaseURL: base, APIKey: "go-fixture-credential"}})
		}},
		{"intern-decision", "/v1/decisions", "", `{"data":`, func(base string) aidecisions.Provider {
			return interndecision.New(interndecision.Config{BaseURL: base, APIKey: "go-fixture-credential"})
		}},
		{"liquid-d1", "/decisions/v1/systemone", "d1", `{"base64":`, func(base string) aidecisions.Provider {
			return liquidd1.New(liquidd1.Config{Connection: liquidd1.Connection{BaseURL: base, APIKey: "go-fixture-credential"}})
		}},
		{"liquid-d1-self-hosted", "/v1/systemone", "d1", `{"base64":`, func(base string) aidecisions.Provider {
			return liquidd1.New(liquidd1.Config{Connection: liquidd1.Connection{APIKey: "go-fixture-credential"}, DecisionsURL: base})
		}},
	}
}

func testQuestions(t *testing.T, images bool) aidecisions.Input {
	t.Helper()
	state, err := aidecisions.JSONState(map[string]string{"fixture": "a message about an invoice"})
	if err != nil {
		t.Fatal(err)
	}
	floor := 0.8
	input := aidecisions.Input{State: state, MinConfidence: &floor, Questions: map[string]aidecisions.Question{
		"department": aidecisions.Choice("Route this ticket", aidecisions.Option{Label: "billing", Description: "invoices"},
			aidecisions.Option{Label: "technical", Description: "errors"}),
		"urgency":   aidecisions.Score("How urgent is it?", "low", "normal", "urgent"),
		"__proto__": aidecisions.YesNo("Is this about an invoice?", "question about an invoice", "other topic"),
	}}
	if images {
		input.Images = []aidecisions.Image{{MIMEType: "image/png", Data: []byte("\x89PNG\r\n\x1a\n")}}
	}
	return input
}

func TestSystemOneDecisionProtocols(t *testing.T) {
	t.Setenv("LIQUID_DECISIONS_URL", "")
	for _, fixture := range protocols() {
		t.Run(fixture.name, func(t *testing.T) {
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.Method != http.MethodPost || r.URL.Path != fixture.route || r.Header.Get("Authorization") != "Bearer go-fixture-credential" {
					t.Error("decision method, path, or authorization changed")
				}
				var request struct {
					Model     string
					State     map[string]string
					Questions map[string]struct {
						Type, Instructions string
						Criteria           json.RawMessage
					}
					Images []json.RawMessage
				}
				if json.NewDecoder(r.Body).Decode(&request) != nil || request.Model != fixture.model || len(request.Questions) != 3 ||
					request.State["fixture"] != "a message about an invoice" || request.Questions["__proto__"].Type != "noul" ||
					string(request.Questions["__proto__"].Criteria) != `{"false":"other topic","true":"question about an invoice"}` ||
					string(request.Questions["urgency"].Criteria) != `["low","normal","urgent"]` {
					t.Error("decision question envelope changed")
				}
				if fixture.imagePrefix != "" && (len(request.Images) != 1 || !strings.HasPrefix(string(request.Images[0]), fixture.imagePrefix)) ||
					fixture.imagePrefix == "" && len(request.Images) != 0 {
					t.Error("decision image representation changed")
				}
				fmt.Fprint(w, `{"model":"go-decision-fixture","usage":{"input_tokens":12,"output_tokens":6},"answers":{`+
					`"department":{"choice":"unavailable","probabilities":{"billing":0.72,"technical":0.28},"confidence":0.99},`+
					`"urgency":{"probabilities":{"0":0.1,"1":0.3,"2":0.6}},`+
					`"__proto__":{"noul":0.92}}}`)
			}))
			defer server.Close()
			provider := fixture.new(server.URL)
			result, err := provider.Decide(t.Context(), testQuestions(t, fixture.imagePrefix != ""))
			if err != nil || result.Model != "go-decision-fixture" || result.Usage == nil || result.Usage.InputTokens != 12 || len(result.Answers) != 3 {
				t.Fatalf("decision response did not normalize: %v", err)
			}
			choice, matched := result.Answers["department"].(aidecisions.ChoiceAnswer)
			if !matched || choice.Choice != "billing" || choice.Confidence != .72 || choice.LowConfidence == nil || !*choice.LowConfidence {
				t.Fatal("choice did not use the requested distribution")
			}
			score, matched := result.Answers["urgency"].(aidecisions.ScoreAnswer)
			if !matched || score.Score != 1.5 || score.Level != 2 || score.Confidence != .60 {
				t.Fatal("score did not use the expected level index")
			}
			yes, matched := result.Answers["__proto__"].(aidecisions.YesNoAnswer)
			if !matched || !yes.Answer || yes.Probability != .92 || yes.LowConfidence == nil || *yes.LowConfidence {
				t.Fatal("yes/no result lost the threshold decision")
			}
			if fixture.imagePrefix == "" {
				if _, err = provider.Decide(t.Context(), testQuestions(t, true)); !errors.Is(err, aidecisions.ErrImages) {
					t.Fatal("text-only provider accepted an image request")
				}
			}
		})
	}
}

func TestDecisionRegistryAndInvalidQuestion(t *testing.T) {
	var registry bond.Registry
	first := jev.New(jev.Config{})
	second := laya.New(laya.Config{})
	if err := bond.RegisterNamed(&registry, aidecisions.Category, "go-first", first); err != nil {
		t.Fatal(err)
	}
	if selected, err := aidecisions.RequireProvider(&registry); err != nil || selected != first {
		t.Fatal("sole named fallback failed")
	}
	if err := bond.RegisterNamed(&registry, aidecisions.Category, "go-second", second); err != nil {
		t.Fatal(err)
	}
	if aidecisions.HasProvider(&registry, "") || !aidecisions.HasProvider(&registry, "go-second") {
		t.Fatal("ambiguous default resolved implicitly")
	}
	all, err := aidecisions.AllProviders(&registry)
	if err != nil || len(all) != 2 || all["go-first"] != first {
		t.Fatal("named providers were not listed")
	}
	if err := aidecisions.SetProvider(&registry, second); err != nil {
		t.Fatal(err)
	}
	if selected, ok := aidecisions.GetProvider(&registry); !ok || selected != second {
		t.Fatal("explicit default failed")
	}
	var installed bond.Registry
	if err := installed.ExpectSingleton(aidecisions.Category); err != nil {
		t.Fatal(err)
	}
	if err := aidecisions.SetNamedProvider(&installed, "go-first", first); err != nil {
		t.Fatal(err)
	}
	if err := aidecisions.SetNamedProvider(&installed, "go-second", second); err != nil {
		t.Fatal(err)
	}
	if selected, err := aidecisions.RequireProvider(&installed); err != nil || selected != first || installed.Validate() != nil {
		t.Fatal("typed named registration did not retain its first default")
	}
	input := aidecisions.Input{State: aidecisions.TextState("ticket"), Questions: map[string]aidecisions.Question{
		"route": aidecisions.Choice("route", aidecisions.Option{Label: "same"}, aidecisions.Option{Label: "same"}),
	}}
	if err := input.Validate(); !errors.Is(err, aidecisions.ErrInput) {
		t.Fatal("duplicate answer labels were accepted")
	}
}

func TestDecisionRetryAndMalformedAnswers(t *testing.T) {
	var calls atomic.Int32
	var retryAfter atomic.Value
	retryAfter.Store("0")
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		if n := calls.Add(1); n == 1 || n == 3 {
			w.Header().Set("Retry-After", retryAfter.Load().(string))
			w.WriteHeader(http.StatusServiceUnavailable)
			return
		}
		fmt.Fprint(w, `{"answers":{}}`)
	}))
	defer server.Close()
	provider := jev.New(jev.Config{BaseURL: server.URL, APIKey: "go-fixture-credential"})
	if _, err := provider.Decide(t.Context(), testQuestions(t, false)); !errors.Is(err, aidecisions.ErrResponse) || calls.Load() != 2 {
		t.Fatal("temporary refusal or incomplete answer handled incorrectly")
	}
	retryAfter.Store("10")
	ctx, cancel := context.WithTimeout(t.Context(), 500*time.Millisecond)
	defer cancel()
	if _, err := provider.Decide(ctx, testQuestions(t, false)); !errors.Is(err, context.DeadlineExceeded) || calls.Load() != 3 {
		t.Fatal("decision request ignored cancellation during Retry-After")
	}
}

func TestSystemOneProviderConfigurationAndLimits(t *testing.T) {
	t.Setenv("TYPESAFE_API_KEY", "")
	t.Setenv("LIQUID_API_KEY", "")
	t.Setenv("LIQUID_DECISIONS_URL", "")
	var requests atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		requests.Add(1)
		w.WriteHeader(http.StatusBadRequest)
	}))
	t.Cleanup(server.Close)
	for _, fixture := range protocols() {
		t.Run(fixture.name, func(t *testing.T) {
			provider := fixture.new(server.URL)
			declared, ok := provider.(interface{ SecretDefinitions() []secrets.Definition })
			if !ok || len(declared.SecretDefinitions()) == 0 {
				t.Fatal("provider did not expose its source credential declarations")
			}
			service := secrets.New(nil)
			if err := service.Register(declared.SecretDefinitions()...); err != nil || len(service.Definitions(nil)) != len(declared.SecretDefinitions()) {
				t.Fatal("provider configuration declarations could not be registered")
			}
		})
	}
	ctx := t.Context()
	for _, fixture := range []struct {
		provider aidecisions.Provider
		help     string
	}{
		{jev.New(jev.Config{BaseURL: server.URL}), "https://docs.typesafe.ai/api"},
		{liquidd1.New(liquidd1.Config{Connection: liquidd1.Connection{BaseURL: server.URL}}), "https://console.liquid.ai"},
	} {
		_, err := fixture.provider.Decide(ctx, testQuestions(t, false))
		var config *secrets.ConfigError
		if !errors.As(err, &config) || config.StatusCode() != 503 || !strings.Contains(config.Error(), fixture.help) {
			t.Fatal("hosted provider did not fail early with actionable credential guidance")
		}
	}
	base := aidecisions.TextState("go-synthetic")
	input := aidecisions.Input{State: base, Questions: map[string]aidecisions.Question{"scale": aidecisions.Score("How urgent?", "one", "two", "three")}}
	k := kev.New(kev.Config{Connection: kev.Connection{BaseURL: server.URL}, MaxOptions: 2})
	if _, err := k.Decide(ctx, input); !errors.Is(err, aidecisions.ErrInput) {
		t.Fatal("Kev accepted more levels than its configured head")
	}
	input.Questions["scale"] = aidecisions.Choice("Which option?", aidecisions.Option{Label: "one"}, aidecisions.Option{Label: "two"})
	j := jeff.New(jeff.Config{Connection: jeff.Connection{BaseURL: server.URL}, MaxOptions: 1})
	if _, err := j.Decide(ctx, input); !errors.Is(err, aidecisions.ErrInput) {
		t.Fatal("Jeff accepted more options than its configured head")
	}
	for i := range 16 {
		input.Questions[fmt.Sprintf("go-question-%d", i)] = aidecisions.YesNo("Does this match?", "", "")
	}
	intern := interndecision.New(interndecision.Config{BaseURL: server.URL})
	if _, err := intern.Decide(ctx, input); !errors.Is(err, aidecisions.ErrInput) {
		t.Fatal("Intern-Decision accepted more than 16 questions")
	}
	free := testQuestions(t, true)
	free.Model = "d1:free"
	d1 := liquidd1.New(liquidd1.Config{DecisionsURL: server.URL})
	if _, err := d1.Decide(ctx, free); !errors.Is(err, aidecisions.ErrImages) || requests.Load() != 0 {
		t.Fatal("the text-only Liquid model accepted images, or invalid input reached a provider")
	}
}

func TestSystemOneTypedResponsesAndRetryAfter(t *testing.T) {
	var calls atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer go-fixture-decision" || r.Header.Get("X-Go-Decision") != "go-per-request" {
			t.Error("provider settings did not set the expected request headers")
		}
		var request struct{ Model string }
		if json.NewDecoder(r.Body).Decode(&request) != nil || request.Model != "go-overridden-model" {
			t.Error("a caller's input model did not override the provider default")
		}
		switch calls.Add(1) {
		case 1, 2:
			w.Header().Set("Retry-After", "0.01")
			w.WriteHeader(http.StatusTooManyRequests)
		case 3:
			fmt.Fprint(w, `{"answers":{"department":{"choice":"technical","probabilities":{"billing":0,"technical":0}},"urgency":{"score":1.25,"probabilities":{"0":0,"1":0,"2":0}},"__proto__":{"noul":0}}}`)
		default:
			w.WriteHeader(http.StatusUnauthorized)
			fmt.Fprint(w, `{"detail":"go-private-upstream-details"}`)
		}
	}))
	t.Cleanup(server.Close)
	t.Setenv("TYPESAFE_API_KEY", "go-fixture-decision")
	t.Setenv("TYPESAFE_BASE_URL", server.URL)
	provider := jev.New(jev.Config{Model: "go-provider-default", Headers: func(context.Context) (http.Header, error) {
		return http.Header{"X-Go-Decision": {"go-per-request"}}, nil
	}})
	input := testQuestions(t, false)
	input.Model = "go-overridden-model"
	result, err := provider.Decide(t.Context(), input)
	if err != nil || calls.Load() != 3 {
		t.Fatal("temporary upstream refusal did not retry to success")
	}
	choice, choiceOK := result.Answers["department"].(aidecisions.ChoiceAnswer)
	score, scoreOK := result.Answers["urgency"].(aidecisions.ScoreAnswer)
	yes, yesOK := result.Answers["__proto__"].(aidecisions.YesNoAnswer)
	if !choiceOK || choice.Choice != "technical" || choice.Confidence != 0 || choice.LowConfidence == nil || !*choice.LowConfidence ||
		!scoreOK || score.Score != 1.25 || score.Confidence != 0 || !yesOK || yes.Answer || yes.Confidence != 1 {
		t.Fatal("typed probability, low confidence, or provider score changed during normalization")
	}
	_, err = provider.Decide(t.Context(), input)
	var failure *aidecisions.ProviderError
	if !errors.As(err, &failure) || failure.StatusCode() != 401 || strings.Contains(failure.Error(), "go-private-upstream-details") || calls.Load() != 4 {
		t.Fatal("permanent upstream refusal did not preserve its status safely")
	}
}

func TestJevSyntheticDecisionLive(t *testing.T) {
	if os.Getenv("MOLECULE_TEST_JEV") != "1" || os.Getenv("TYPESAFE_API_KEY") == "" {
		t.Skip("requires an explicitly enabled TypeSafe AI credential")
	}
	provider := jev.New(jev.Config{BaseURL: jev.DefaultURL})
	answer, err := provider.Decide(t.Context(), aidecisions.Input{State: aidecisions.TextState("I would like a copy of the invoice for my order."),
		Questions: map[string]aidecisions.Question{"billing": aidecisions.YesNo("Is the customer asking for an invoice?", "requests an invoice", "no invoice requested")}})
	if err != nil {
		t.Fatal(err)
	}
	verdict, ok := answer.Answers["billing"].(aidecisions.YesNoAnswer)
	if !ok || verdict.Probability < 0.5 || !verdict.Answer {
		t.Fatal("real Jev response did not answer the synthetic billing question")
	}
}
