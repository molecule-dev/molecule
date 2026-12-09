package madlad_test

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/molecule-dev/molecule/go/bonds/translation/madlad"
	"github.com/molecule-dev/molecule/go/core/translation"
	"github.com/molecule-dev/molecule/go/internal/translatewire"
	"github.com/molecule-dev/molecule/go/internal/vendorwire"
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
	if _, err := provider.Translate(t.Context(), request); !errors.As(err, &unsupported) || unsupported.Code() != "UNSUPPORTED_LANGUAGE" || translations.Load() != 4 {
		t.Fatalf("unsupported language reached translation endpoint: %v", err)
	}
	units := translatewire.UTF16Units(request.Texts[0]) + translatewire.UTF16Units(request.Texts[1])
	if usage, err := provider.Usage(t.Context()); err != nil || usage.Count != units || usage.Limit != nil {
		t.Fatalf("sidecar usage = %+v, %v", usage, err)
	}
}

func TestMADLADLanguageAndPlaceholderUtilities(t *testing.T) {
	for input, want := range map[string]string{"ZH-Hant-HK": "zh_Hant", "zh_SG": "zh", "pt-BR": "pt", "nb": "no", "iw": "he", "in": "id", "tl": "fil", " ms_Arab ": "ms_Arab"} {
		if got := madlad.LanguageToken(input, []string{"ms_Arab"}); got != want {
			t.Errorf("unexpected token for %s: %s", input, got)
		}
	}
	if madlad.LanguageName("de") != "German" || madlad.LanguageName("xx-x-invalid_") != "xx-x-invalid_" ||
		!madlad.IsTranslatable("Ü") || !madlad.IsTranslatable("٣") || madlad.IsTranslatable(" 🧪! ") {
		t.Fatal("language names or translatable text classification diverged")
	}
	text, err := madlad.SplitProtected("\tleft go-private right [7] 🎉", []string{"go-priv", "go-private", "go-private", ""})
	if err != nil || !slices.Equal(text.Originals, []string{"go-private", "[7]"}) {
		t.Fatal("reserved markers or overlapping literals were lost")
	}
	for _, form := range []madlad.MarkerForm{madlad.BracketMarkers, madlad.XMLMarkers, madlad.MathMarkers} {
		masked, err := madlad.MaskWith(text, form)
		if err != nil || strings.Contains(masked, "go-private") || !madlad.MarkersIntact(masked, 2, form) ||
			madlad.MarkersIntact(masked+masked, 2, form) || madlad.MarkersIntact(masked, 3, form) {
			t.Fatal("protected marker integrity was not enforced")
		}
		roundTrip, ok := madlad.UnmaskWith(masked, text.Originals, form)
		if !ok || roundTrip != "\tleft go-private right [7] 🎉" {
			t.Fatal("unmask failed to preserve the protected source")
		}
	}
	assembled, err := madlad.AssemblePieces(text, []string{" gauche  ", " droite\n", "ignored"})
	if err != nil || assembled != "\tgauche go-private droite [7] 🎉" {
		t.Fatal("assembly lost original whitespace or punctuation")
	}
	if _, err := madlad.AssemblePieces(text, nil); err == nil || madlad.MarkersIntact("", -1, madlad.BracketMarkers) {
		t.Fatal("invalid protected fragments were accepted")
	}
}

func TestMADLADLanguageLookupSurvivesCallerCancellation(t *testing.T) {
	started, release := make(chan struct{}), make(chan struct{})
	var lookups atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/languages" {
			t.Error("unexpected sidecar language path")
		}
		if lookups.Add(1) == 1 {
			close(started)
		}
		select {
		case <-release:
			_, _ = fmt.Fprint(w, `{"languages":["de"]}`)
		case <-r.Context().Done():
		}
	}))
	defer server.Close()
	provider, err := madlad.New(madlad.Config{BaseURL: server.URL})
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	first := make(chan error, 1)
	go func() { _, err := provider.Languages(ctx, translation.Target); first <- err }()
	<-started
	cancel()
	err = <-first
	close(release)
	if !errors.Is(err, context.Canceled) {
		t.Fatal("the first caller did not receive its own cancellation")
	}
	if languages, err := provider.Languages(t.Context(), translation.Source); err != nil || len(languages) != 1 ||
		languages[0].Code != "de" || lookups.Load() != 1 {
		t.Fatal("a caller cancellation poisoned or duplicated the shared language lookup")
	}
}

func TestMADLADScopesCredentialsAndPreservesFailureStatus(t *testing.T) {
	const fixtureKey = "go-madlad-synthetic-binding"
	newSidecar := func(wantKey string) *httptest.Server {
		t.Helper()
		return httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.Header.Get("Authorization") != wantKey {
				t.Error("MADLAD sent the wrong credential scope")
			}
			if r.URL.Path == "/languages" {
				_, _ = fmt.Fprint(w, `{"languages":["de"]}`)
				return
			}
			w.WriteHeader(http.StatusUnprocessableEntity)
			_, _ = fmt.Fprint(w, `{"error":"go-madlad-private-upstream-detail"}`)
		}))
	}
	configured := newSidecar("Bearer " + fixtureKey)
	defer configured.Close()
	other := newSidecar("")
	defer other.Close()
	t.Setenv("MADLAD_BASE_URL", configured.URL+"/")
	t.Setenv("MADLAD_API_KEY", fixtureKey)
	for _, endpoint := range []string{"", other.URL} {
		provider, err := madlad.New(madlad.Config{BaseURL: endpoint})
		if err != nil {
			t.Fatal(err)
		}
		_, err = provider.Translate(t.Context(), translation.Request{TargetLang: "de", Texts: []string{"hi🚀"}})
		var failure *vendorwire.Failure
		if !errors.As(err, &failure) || failure.Status != 422 || strings.Contains(err.Error(), "private-upstream-detail") || strings.Contains(fmt.Sprintf("%#v %+v", provider, provider), fixtureKey) {
			t.Fatal("MADLAD lost the safe status or exposed a fixture value")
		}
		if usage, err := provider.Usage(t.Context()); err != nil || usage.Count != 4 || usage.Limit != nil {
			t.Fatal("MADLAD did not meter attempted UTF-16 input once")
		}
	}
}
