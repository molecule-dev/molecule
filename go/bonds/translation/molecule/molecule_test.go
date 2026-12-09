package molecule_test

import (
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/molecule-dev/molecule/go/bonds/translation/molecule"
	"github.com/molecule-dev/molecule/go/core/translation"
)

func TestHostedTranslationContractAndRefusals(t *testing.T) {
	var calls atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		n := calls.Add(1)
		if r.Method != http.MethodPost || r.URL.Path != "/api/v1/services/translation/translate" || r.Header.Get("Authorization") != "Bearer go-translation-fixture" {
			t.Error("unexpected hosted translation route or credentials")
		}
		var payload map[string]any
		if err := json.NewDecoder(r.Body).Decode(&payload); err != nil {
			t.Error("hosted translation request was not JSON")
		}
		texts, _ := payload["text"].([]any)
		protected, _ := payload["protect"].([]any)
		if len(payload) != 5 || len(texts) != 1 || texts[0] != "Hello go-display🙂" || payload["targetLang"] != "es" ||
			payload["sourceLang"] != "en" || len(protected) != 1 || protected[0] != "go-display🙂" || payload["context"] != "fixture" {
			t.Error("hosted translation request did not preserve the exact public fields")
		}
		w.Header().Set("Content-Type", "application/json")
		switch n {
		case 1:
			_, _ = w.Write([]byte(`{"translations":[{"text":"Hola go-display🙂","detectedSourceLang":"en"}]}`))
		case 2:
			w.WriteHeader(http.StatusPaymentRequired)
			_, _ = w.Write([]byte(`{"errorKey":"broker.error.budgetExceeded","error":"go-private-response-details"}`))
		case 3:
			_, _ = w.Write([]byte(`{"translations":[{"text":null}]}`))
		default:
			_, _ = w.Write([]byte(`{"translations":[{"text":"Hola","detectedSourceLang":"en"}]}`))
		}
	}))
	defer server.Close()
	ctx := t.Context()
	t.Setenv("MOLECULE_API_KEY", "")
	request := translation.Request{Texts: []string{"Hello go-display🙂"}, SourceLang: "en", TargetLang: "es", Context: "fixture",
		Protect: []string{"go-display🙂"}, Formality: "more", GlossaryID: "ignored", TagHandling: "html"}
	empty, err := molecule.New(molecule.Config{ServicesURL: server.URL + "/api/v1/services"})
	if err != nil {
		t.Fatal(err)
	}
	var failure *molecule.ServiceError
	if _, err := empty.Translate(ctx, request); !errors.As(err, &failure) || failure.Status != 401 || failure.Key != "aiTranslationMolecule.error.missingKey" || calls.Load() != 0 {
		t.Fatalf("missing key error = %v; requests = %d", err, calls.Load())
	}
	provider, err := molecule.New(molecule.Config{APIKey: "go-translation-fixture", ServicesURL: server.URL + "/api/v1/services"})
	if err != nil {
		t.Fatal(err)
	}
	if result, err := provider.Translate(ctx, request); err != nil || len(result.Translations) != 1 || result.Translations[0].Text != "Hola go-display🙂" {
		t.Fatalf("typed translation = %+v, %v", result, err)
	}
	if _, err := provider.Translate(ctx, request); !errors.As(err, &failure) || failure.Status != 402 || failure.Key != "broker.error.budgetExceeded" ||
		strings.Contains(err.Error(), "go-private-response-details") {
		t.Fatalf("hosted translation refusal = %v", err)
	}
	if _, err := provider.Translate(ctx, request); !errors.As(err, &failure) || failure.Status != 502 {
		t.Fatalf("malformed hosted response error = %v", err)
	}
	if _, err := provider.Translate(ctx, request); !errors.Is(err, translation.ErrPlaceholder) {
		t.Fatalf("translation with a missing protected literal error = %v", err)
	}
	if usage, err := provider.Usage(ctx); err != nil || usage.Count != 18 || usage.Limit != nil {
		t.Fatalf("UTF-16 usage = %+v, %v", usage, err)
	}
}

func TestHostedTranslationLanguages(t *testing.T) {
	t.Setenv("MOLECULE_API_KEY", "")
	t.Setenv("MOLECULE_SERVICES_URL", "")
	provider, err := molecule.New(molecule.Config{})
	if err != nil {
		t.Fatal(err)
	}
	ctx := t.Context()
	source, err := provider.Languages(ctx, translation.Source)
	if err != nil || len(source) != 80 || source[0].Code != "af" || source[len(source)-1].Code != "zu" ||
		!slices.Contains(source, translation.Language{Code: "pt-BR", Name: "Brazilian Portuguese"}) {
		t.Fatal("the public language list changed its codes, order, or language names")
	}
	target, err := provider.Languages(ctx, translation.Target)
	if err != nil || !slices.Equal(source, target) {
		t.Fatal("hosted languages differed by translation direction")
	}
	source[0].Code = "go-invalid"
	again, err := provider.Languages(ctx, translation.Source)
	if err != nil || !slices.Equal(again, target) {
		t.Fatal("a caller modified the provider's published languages")
	}
}
