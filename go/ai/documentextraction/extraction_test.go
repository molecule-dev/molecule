package documentextraction

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"slices"
	"strings"
	"testing"

	"github.com/molecule-dev/molecule/go/bonds/ai/opencompat"
	"github.com/molecule-dev/molecule/go/core/ai"
	"github.com/molecule-dev/molecule/go/internal/aicompose"
)

type scriptedExtraction struct {
	text string
	call ai.Chat
}

func (*scriptedExtraction) Name() string { return "go-fixture" }

func (p *scriptedExtraction) Chat(_ context.Context, call ai.Chat, emit ai.Emit) error {
	p.call = call
	if err := emit(ai.Event{Type: "text", Content: p.text}); err != nil {
		return err
	}
	return emit(ai.Event{Type: "done"})
}

func TestDocumentExtractionPreservesTypesAndFlagsUnknownValues(t *testing.T) {
	chat := &scriptedExtraction{text: "Result:\n```json\n" +
		`{"data":{"account":"go-fixture","total":0,"cleared":false,"due":"2026-02-31","items":[1,2],"details":{"note":"go-data"},
		"wrong":"8","go-unrequested":"go-data","empty":null},"confidence":{"account":4,"total":0.8,"cleared":0,"wrong":1,"go-unrequested":1},"reasoning":"go-reason"}` + "\n```"}
	extractor := New(nil, chat)
	fields := []Field{{Name: "account", Type: String}, {Name: "total", Type: Number, Required: true}, {Name: "cleared", Type: Boolean, Required: true},
		{Name: "due", Type: Date, Required: true}, {Name: "items", Type: Array}, {Name: "details", Type: Object},
		{Name: "wrong", Type: Number, Required: true}, {Name: "empty", Type: String, Required: true}, {Name: "absent", Type: String, Required: true}}
	result, err := extractor.ExtractFields(t.Context(), Request{Text: "go-document", Fields: fields, Context: "go-invoice", Model: "go-model"})
	if err != nil || result.Data["account"] != "go-fixture" || result.Data["total"] != json.Number("0") || result.Data["cleared"] != false ||
		result.Data["due"] != nil || result.Data["wrong"] != nil || result.Data["go-unrequested"] != nil ||
		!slices.Equal(MissingRequiredFields(result, fields), []string{"due", "wrong", "empty", "absent"}) {
		t.Fatal("extraction returned an unrequested, mistyped, or missing field as valid")
	}
	if result.Confidence["account"] != 1 || result.Confidence["total"] != .8 || len(result.Confidence) != 3 || result.Reasoning != "go-reason" ||
		chat.call.Model != "go-model" || chat.call.Temperature == nil || *chat.call.Temperature != 0 ||
		!strings.Contains(*chat.call.Messages[1].Text, "go-invoice") {
		t.Fatal("extraction lost confidence, reasoning or request options")
	}
	chat.text = `{"data":[]}`
	result, err = extractor.ExtractFields(t.Context(), Request{Text: "go-document", Fields: fields})
	if err != nil || result.Data == nil || len(result.Data) != 0 || result.Reasoning != "AI returned malformed JSON" {
		t.Fatal("malformed reply did not preserve the documented extraction fallback")
	}
	if _, err := extractor.ExtractFields(t.Context(), Request{Text: "go-document", Fields: []Field{fields[0], fields[0]}}); !errors.Is(err, ErrInput) {
		t.Fatal("duplicate extraction fields were accepted")
	}
	if _, err := New(nil, nil).ExtractFields(t.Context(), Request{Text: "go-document", Fields: fields}); !errors.Is(err, aicompose.ErrProvider) {
		t.Fatal("missing AI bond was not reported")
	}
}

func TestOpenAIDocumentExtractionLive(t *testing.T) {
	if os.Getenv("MOLECULE_TEST_AI_COMPOSITION") != "1" || os.Getenv("OPENAI_API_KEY") == "" {
		t.Skip("requires an opted-in OpenAI chat credential")
	}
	chat, err := opencompat.New(opencompat.Config{Name: "openai", Endpoint: "https://api.openai.com/v1/chat/completions",
		DefaultModel: "gpt-4.1-mini", APIKey: os.Getenv("OPENAI_API_KEY")})
	if err != nil {
		t.Fatal("could not initialize OpenAI chat")
	}
	fields := []Field{
		{Name: "units", Type: Number, Description: "The count printed after Units.", Required: true},
		{Name: "event_date", Type: Date, Description: "The date printed after Event date.", Required: true},
		{Name: "tracking_number", Type: String, Description: "A parcel tracking identifier, or null if absent.", Required: true},
	}
	result, err := New(nil, chat).ExtractFields(t.Context(), Request{Text: "Inventory test receipt.\nUnits: 4\nEvent date: 2026-05-04", Fields: fields})
	units, _ := result.Data["units"].(json.Number)
	count, _ := units.Float64()
	date, _ := result.Data["event_date"].(string)
	dateMatches := date == "2026-05-04" || strings.HasPrefix(date, "2026-05-04T")
	missingMatches := slices.Equal(MissingRequiredFields(result, fields), []string{"tracking_number"})
	if err != nil || count != 4 || !dateMatches || !missingMatches {
		t.Fatalf("live extraction assertions failed: provider=%t units=%t event date=%t absent identifier=%t",
			err == nil, count == 4, dateMatches, missingMatches)
	}
}
