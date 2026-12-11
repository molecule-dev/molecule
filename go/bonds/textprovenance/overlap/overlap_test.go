package overlap

import (
	"slices"
	"testing"

	"github.com/molecule-dev/molecule/go/bonds/agenttranscript/markdownchat"
	"github.com/molecule-dev/molecule/go/core/agenttranscript"
	"github.com/molecule-dev/molecule/go/core/textprovenance"
	"github.com/molecule-dev/molecule/go/infrastructure/bond"
)

func TestParagraphProvenanceContract(t *testing.T) {
	reader := markdownchat.Reader{}
	first, err := reader.Read(agenttranscript.Input{Text: "User: draft a short go note\nAssistant: Blue lantern lights the garden. The bright red bench. Café lights come on."})
	if err != nil {
		t.Fatal(err)
	}
	second := agenttranscript.Session{Model: "go-rewrite", Turns: []agenttranscript.Turn{
		{Role: agenttranscript.User, Text: "Keep the bright red bench and use this new revision."},
		{Role: agenttranscript.Assistant, Text: "Blue lantern lights the garden.", Files: []agenttranscript.FileWrite{{Path: "go-note.md", Text: "Purple chrysanthemums unfold slowly."}, {Path: "go-short.md", Text: "Snowy fountain"}}},
	}}
	registry := new(bond.Registry)
	if err := bond.Register[textprovenance.Provider](registry, textprovenance.Category, Provider{}); err != nil {
		t.Fatal(err)
	}
	provider, ok := bond.Get[textprovenance.Provider](registry, textprovenance.Category)
	if !ok {
		t.Fatal("provenance attribution did not bind")
	}
	result := provider.Attribute(textprovenance.Input{Sessions: []agenttranscript.Session{first, second}, Paragraphs: []string{
		"**Blue lantern** lights the garden.", "The bright red bench", "Purple [chrysanthemums](https://example.invalid/go-plant) unfold slowly", "Snowy fountain", "Café lights come on.", "",
	}})
	if len(result.Paragraphs) != 6 || result.Words != 19 || result.AIWords != 15 || result.AIShare != 15.0/19 ||
		!slices.Equal(result.Prompts, []string{"Keep the bright red bench and use this new revision.", "draft a short go note"}) {
		t.Fatalf("unexpected aggregate provenance: %+v", result)
	}
	firstMatch := result.Paragraphs[0]
	if firstMatch.Source == nil || *firstMatch.Source != (textprovenance.Source{Session: 1, Turn: 1}) || firstMatch.Model != "go-rewrite" || firstMatch.AIWords != 5 ||
		result.Paragraphs[1].Origin != textprovenance.Human || result.Paragraphs[1].AIWords != 0 || result.Paragraphs[2].AIWords != 4 ||
		result.Paragraphs[3].AIWords != 2 || result.Paragraphs[5].Words != 0 {
		t.Fatal("provenance did not respect user text priority, the latest revision, or assistant file contents")
	}
	threshold := 0.9
	strict := provider.Attribute(textprovenance.Input{Paragraphs: []string{"Blue lantern lights the garden extra user words"}, Sessions: []agenttranscript.Session{first}, Options: textprovenance.Options{MinAIShare: &threshold}})
	if strict.Paragraphs[0].Origin != textprovenance.Human || strict.Paragraphs[0].AIWords != 5 || strict.AIWords != 0 {
		t.Fatal("the stricter threshold should preserve paragraph overlap without attributing the paragraph to AI")
	}
}
