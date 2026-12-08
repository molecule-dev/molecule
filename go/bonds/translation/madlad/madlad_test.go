package madlad_test

import (
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/molecule-dev/molecule/go/bonds/translation/madlad"
	"github.com/molecule-dev/molecule/go/core/translation"
	"github.com/molecule-dev/molecule/go/internal/translatewire"
)

func TestMADLADSidecarProtocolAndFallback(t *testing.T) {
	var lists, translations atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer go-madlad-fixture" {
			t.Error("missing sidecar authorization header")
		}
		w.Header().Set("Content-Type", "application/json")
		if r.Method == http.MethodGet && r.URL.Path == "/sidecar/languages" {
			if lists.Add(1) == 1 {
				w.WriteHeader(http.StatusServiceUnavailable)
				_, _ = w.Write([]byte(`{"error":"restarting"}`))
				return
			}
			_, _ = w.Write([]byte(`{"languages":["de","zh_Hant","no","ms_Arab"]}`))
			return
		}
		if r.Method != http.MethodPost || r.URL.Path != "/sidecar/translate" {
			t.Error("unexpected MADLAD sidecar endpoint")
		}
		var payload struct {
			Texts     []string
			Target    string
			BeamSize  int
			MaxLength int
		}
		if err := json.NewDecoder(r.Body).Decode(&payload); err != nil || payload.Target != "zh_Hant" || payload.BeamSize != 2 || payload.MaxLength != 128 ||
			strings.Contains(strings.Join(payload.Texts, " "), "go-private") || strings.Contains(strings.Join(payload.Texts, " "), "[7]") {
			t.Error("incorrect MADLAD language, decode options, or protected input")
		}
		var result []string
		switch translations.Add(1) {
		case 1:
			if len(payload.Texts) != 2 || !strings.Contains(payload.Texts[0], "[0] [1]") || !strings.Contains(payload.Texts[1], "[0]") {
				t.Error("the first pass did not use bracket markers")
			}
			result = []string{"changed", "dropped"}
		case 2:
			if len(payload.Texts) != 2 || !strings.Contains(payload.Texts[0], "<x0/> <x1/>") || !strings.Contains(payload.Texts[1], "<x0/>") {
				t.Error("the second pass did not use XML-shaped markers")
			}
			result = []string{"< x 1 /> first <x0/>", "still dropped"}
		case 3:
			if len(payload.Texts) != 1 || !strings.Contains(payload.Texts[0], "⟦0⟧") {
				t.Error("only the unresolved text should reach the third marker pass")
			}
			result = []string{"lost"}
		case 4:
			if !slices.Equal(payload.Texts, []string{"left", "right🙂"}) {
				t.Error("last resort did not split the remaining text around its placeholder")
			}
			result = []string{" translation-left ", "translation-right🙂"}
		default:
			t.Error("unexpected repeated translation request")
		}
		_ = json.NewEncoder(w).Encode(map[string][]string{"translations": result})
	}))
	defer server.Close()
	provider, err := madlad.New(madlad.Config{BaseURL: server.URL + "/sidecar", APIKey: "go-madlad-fixture", BatchSize: 2, BeamSize: 2, MaxLength: 128})
	if err != nil {
		t.Fatal(err)
	}
	request := translation.Request{TargetLang: "ZH-TW", SourceLang: "en", Protect: []string{"go-private-a", "go-private-b"},
		Texts: []string{"hello go-private-a [7]", "\tleft go-private-b right🙂\n"}}
	result, err := provider.Translate(t.Context(), request)
	if err != nil || !slices.Equal(result.Translations, []translation.Text{{Text: "[7] first go-private-a", DetectedSourceLang: "en"},
		{Text: "\ttranslation-left go-private-b translation-right🙂\n", DetectedSourceLang: "en"}}) {
		t.Fatalf("MADLAD marker and split fallback = %+v, %v", result, err)
	}
	if languages, err := provider.Languages(t.Context(), translation.Target); err != nil || len(languages) != 4 || languages[1].Code != "zh_Hant" || lists.Load() != 2 {
		t.Fatalf("language lookup was not cached after recovery: %+v, %v, %d", languages, err, lists.Load())
	}
	request.TargetLang = "absent"
	var unsupported *madlad.UnsupportedLanguageError
	if _, err := provider.Translate(t.Context(), request); !errors.As(err, &unsupported) || translations.Load() != 4 {
		t.Fatalf("unsupported language reached translation endpoint: %v", err)
	}
	units := translatewire.UTF16Units(request.Texts[0]) + translatewire.UTF16Units(request.Texts[1])
	if usage, err := provider.Usage(t.Context()); err != nil || usage.Count != units || usage.Limit != nil {
		t.Fatalf("sidecar usage = %+v, %v", usage, err)
	}
}
