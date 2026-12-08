package ai

import (
	"context"
	"encoding/json"
	"errors"
	"math"
	"strings"
	"testing"

	"github.com/molecule-dev/molecule/go/core/i18n"
	"github.com/molecule-dev/molecule/go/infrastructure/bond"
)

type chatFixture string

func (p chatFixture) Name() string                         { return string(p) }
func (chatFixture) Chat(context.Context, Chat, Emit) error { return nil }

type estimateFixture struct {
	chatFixture
	tokens int
	known  bool
}

func (p *estimateFixture) EstimateImageInputTokens(ImageInputSize) (int, bool) {
	return p.tokens, p.known
}

func TestProviderRegistry(t *testing.T) {
	var first, second bond.Registry
	locale := i18n.NewMemory("en")
	locale.Add("en", map[string]string{"ai.error.ambiguousProvider": "Choose a chat backend."})
	if err := i18n.SetProvider(&first, locale); err != nil {
		t.Fatal(err)
	}
	if _, err := RequireProvider(&first); !errors.Is(err, ErrNoProvider) {
		t.Fatal("missing provider was not distinguished from ambiguous selection")
	}
	if err := SetNamedProvider(&first, "fixture", chatFixture("fixture")); err != nil {
		t.Fatal(err)
	}
	if got, err := RequireProvider(&first); err != nil || got.Name() != "fixture" || !HasProvider(&first, "") || !HasProvider(&first, "fixture") {
		t.Fatal("the sole named provider did not resolve as a fallback")
	}
	if HasProvider(&second, "") || HasProvider(&second, "fixture") {
		t.Fatal("a provider crossed application registries")
	}
	if err := SetNamedProvider(&first, "alternate", chatFixture("alternate")); err != nil {
		t.Fatal(err)
	}
	if _, err := RequireProvider(&first); !errors.Is(err, ErrAmbiguousProvider) || err.Error() != "Choose a chat backend." || HasProvider(&first, "") {
		t.Fatal("multiple providers selected an implicit default or lost the localized configuration error")
	}
	if err := SetProvider(&first, chatFixture("explicit")); err != nil {
		t.Fatal(err)
	}
	if got, err := RequireProvider(&first); err != nil || got.Name() != "explicit" {
		t.Fatal("named providers masked an explicit default")
	}
	named, err := GetAllProviders(&first)
	if err != nil || len(named) != 2 {
		t.Fatal("the named provider index lost its entries")
	}
	delete(named, "fixture")
	if got, ok := GetProviderByName(&first, "fixture"); !ok || got.Name() != "fixture" {
		t.Fatal("mutation of the named snapshot changed the registry")
	}
}

func TestOptionalImageEstimate(t *testing.T) {
	image := ImageInputSize{Model: "fixture", MediaType: "image/gif"}
	var nilProvider *estimateFixture
	for _, provider := range []Provider{nil, nilProvider, chatFixture("fixture"), &estimateFixture{tokens: -1, known: true}, &estimateFixture{tokens: 50}} {
		if tokens, known := EstimateImageInputTokens(provider, image); known || tokens != 0 {
			t.Fatal("an unknown or invalid image ceiling was trusted")
		}
	}
	for _, amount := range []int{0, 1024} {
		if tokens, known := EstimateImageInputTokens(&estimateFixture{tokens: amount, known: true}, image); !known || tokens != amount {
			t.Fatal("a documented nonnegative upper bound was discarded")
		}
	}
}

func TestOpaqueAttributionAndPrivateProgress(t *testing.T) {
	key := []byte(strings.Repeat("g", 32))
	const local = "go-fixture-user@example.test"
	first, err := DeriveEndUserID(key, local)
	if err != nil || len(first.Value()) != 64 || strings.Contains(first.Value(), local) {
		t.Fatal("model attribution exposed the underlying user identity")
	}
	second, err := DeriveEndUserID(key, local)
	if err != nil || first != second {
		t.Fatal("model attribution ceased to be stable")
	}
	if _, err = DeriveEndUserID(key[:4], local); err == nil {
		t.Fatal("model attribution accepted an inadequate application key")
	}
	const input = `{"private":"go-private-fixture"}`
	data, err := json.Marshal(Event{Type: "tool_input_delta", ID: "go-call", Chars: 18, InputDelta: input})
	if err != nil || string(data) != `{"type":"tool_input_delta","id":"go-call","chars":18}` {
		t.Fatal("private tool progress was included in the public event")
	}
}

func TestChatMessageWire(t *testing.T) {
	for _, fixture := range []string{
		`{"role":"system","content":"go-guidance"}`,
		`{"role":"user","content":""}`,
		`{"role":"assistant","content":[{"type":"tool_use","id":"go-call","name":"go-tool","input":{},"signature":"go-opaque-proof"}],"reasoning":"go-reasoning"}`,
		`{"role":"user","content":[{"type":"tool_result","tool_use_id":"go-call","content":{"ok":true}}]}`,
	} {
		var message Message
		if err := json.Unmarshal([]byte(fixture), &message); err != nil {
			t.Fatal(err)
		}
		output, err := json.Marshal(message)
		if err != nil || string(output) != fixture {
			t.Fatalf("shared chat history did not round-trip: %v", err)
		}
		if err = json.Unmarshal([]byte(`{"role":"user","content":null}`), &message); err == nil {
			t.Fatal("null chat message content was accepted")
		}
		unchanged, err := json.Marshal(message)
		if err != nil || string(unchanged) != fixture {
			t.Fatal("an invalid replacement changed the original message")
		}
	}
}

func TestChatDefaultsAndToolDeclaration(t *testing.T) {
	zero := 0.0
	config := Config{DefaultModel: "go-default", MaxTokens: 640, Temperature: &zero}
	call, err := config.Apply(Chat{Model: "go-request"})
	if err != nil || call.Model != "go-request" || call.MaxTokens != 640 || call.Temperature == nil || *call.Temperature != 0 {
		t.Fatal("chat lost an explicit model or default parameters")
	}
	invalid := math.Inf(1)
	if _, err = config.Apply(Chat{Temperature: &invalid}); !errors.Is(err, ErrProviderConfig) {
		t.Fatal("chat accepted an unserializable temperature")
	}
	executed := false
	tool := Tool{Name: "go-tool", Description: "Go fixture", Schema: json.RawMessage(`{"type":"object"}`),
		Execute: func(context.Context, json.RawMessage) (json.RawMessage, error) {
			executed = true
			return json.RawMessage(`{"ok":true}`), nil
		}}
	wire, err := json.Marshal(tool)
	if err != nil || executed || string(wire) != `{"name":"go-tool","description":"Go fixture","parameters":{"type":"object"}}` {
		t.Fatal("tool declaration exposed or ran its application callback")
	}
}
