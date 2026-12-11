package conformance_test

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/molecule-dev/molecule/go/bonds/translation/deepl"
	"github.com/molecule-dev/molecule/go/bonds/translation/google"
	"github.com/molecule-dev/molecule/go/core/secrets"
	"github.com/molecule-dev/molecule/go/core/translation"
	"github.com/molecule-dev/molecule/go/infrastructure/bond"
	"github.com/molecule-dev/molecule/go/internal/vendorwire"
)

func TestDeepLWire(t *testing.T) {
	var calls atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "DeepL-Auth-Key fixture" {
			t.Error("DeepL authentication did not reach the stub")
			w.WriteHeader(401)
			return
		}
		switch r.URL.Path {
		case "/v2/languages":
			if r.URL.Query().Get("type") != "target" {
				t.Error("DeepL language type changed")
			}
			_, _ = w.Write([]byte(`[{"language":"DE","name":"German","supports_formality":true}]`))
		case "/v2/usage":
			_, _ = w.Write([]byte(`{"character_count":17,"character_limit":500000}`))
		case "/v2/translate":
			var request struct {
				Text               []string
				Target             string   `json:"target_lang"`
				Source             string   `json:"source_lang"`
				Mode               string   `json:"tag_handling"`
				Ignore             []string `json:"ignore_tags"`
				Formality          string
				Model              string `json:"model_type"`
				Context            string
				Glossary           string `json:"glossary_id"`
				PreserveFormatting *bool  `json:"preserve_formatting"`
			}
			if r.Method != "POST" || json.NewDecoder(r.Body).Decode(&request) != nil || len(request.Text) != 1 || request.Target != "DE" || request.Source != "EN" ||
				request.Mode != "xml" || len(request.Ignore) != 1 || request.Ignore[0] != "x" || request.Formality != "prefer_more" || request.Model != "prefer_quality_optimized" ||
				request.Context != "go translation fixture" || request.Glossary != "fixture-glossary" || request.PreserveFormatting == nil || *request.PreserveFormatting {
				t.Error("DeepL translate request dropped options")
				w.WriteHeader(400)
				return
			}
			if request.Text[0] != "Hello <x>0</x> &amp; <x>1</x>" {
				t.Error("DeepL did not mask overlapping tokens or escape plain text")
			}
			switch calls.Add(1) {
			case 1:
				w.Header().Set("Retry-After", "0")
				w.WriteHeader(503)
			case 2:
				_, _ = w.Write([]byte(`{"translations":[{"text":"<x>1</x> &amp; <x>0</x> Hallo","detected_source_language":"EN"}]}`))
			default:
				_, _ = w.Write([]byte(`{"translations":[{"text":"Hallo <x>0</x>","detected_source_language":"EN"}]}`))
			}
		default:
			t.Error("unexpected DeepL route")
			w.WriteHeader(404)
		}
	}))
	defer srv.Close()
	provider, err := deepl.New(deepl.Config{BaseURL: srv.URL, APIKey: "fixture"})
	if err != nil {
		t.Fatal(err)
	}
	preserve := false
	request := translation.Request{Texts: []string{"Hello {{count}} & go<Brand>"}, TargetLang: "DE", SourceLang: "EN", Formality: "prefer_more",
		ModelType: "prefer_quality_optimized", Protect: []string{"{{count", "{{count}}", "go<Brand>"}, Context: "go translation fixture", GlossaryID: "fixture-glossary", PreserveFormatting: &preserve}
	result, err := provider.Translate(t.Context(), request)
	if err != nil || len(result.Translations) != 1 || result.Translations[0].Text != "go<Brand> & {{count}} Hallo" || result.Translations[0].DetectedSourceLang != "EN" {
		t.Fatalf("DeepL did not restore reordered protected values: %v", err)
	}
	if _, err = provider.Translate(t.Context(), request); !errors.Is(err, translation.ErrPlaceholder) {
		t.Fatal("DeepL silently accepted a lost interpolation placeholder")
	}
	languages, err := provider.Languages(t.Context(), translation.Target)
	if err != nil || len(languages) != 1 || languages[0].Code != "DE" || languages[0].SupportsFormality == nil || !*languages[0].SupportsFormality {
		t.Fatalf("DeepL language metadata did not normalize: %v", err)
	}
	usage, err := provider.Usage(t.Context())
	if err != nil || usage.Count != 17 || usage.Limit == nil || *usage.Limit != 500000 {
		t.Fatalf("DeepL usage did not normalize: %v", err)
	}
}

func TestGoogleTranslationWire(t *testing.T) {
	var calls atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("X-Goog-Api-Key") != "fixture" || r.URL.Query().Has("key") {
			t.Error("Google translation credential should be sent only in a header")
			w.WriteHeader(401)
			return
		}
		if r.URL.Path == "/language/translate/v2/languages" {
			if r.URL.Query().Get("target") != "en" {
				t.Error("Google language title localization changed")
			}
			_, _ = w.Write([]byte(`{"data":{"languages":[{"language":"et"}]}}`))
			return
		}
		var request struct {
			Q                      []string
			Source, Target, Format string
		}
		if r.URL.Path != "/language/translate/v2" || r.Method != "POST" || json.NewDecoder(r.Body).Decode(&request) != nil ||
			request.Source != "en" || request.Target != "et" || request.Format != "html" || len(request.Q) == 0 {
			t.Error("unexpected Google translation request")
			w.WriteHeader(400)
			return
		}
		call := calls.Add(1)
		if call == 1 {
			w.Header().Set("Retry-After", "0")
			w.WriteHeader(403)
			_, _ = w.Write([]byte(`{"error":{"message":"User Rate Limit Exceeded"}}`))
			return
		}
		if call == 2 && len(request.Q) != 128 || call == 3 && len(request.Q) != 1 {
			t.Error("Google translation batch limit changed")
		}
		var translations []map[string]string
		for _, entry := range request.Q {
			if !strings.Contains(entry, `<span translate="no">0</span>`) || !strings.Contains(entry, "&amp;") {
				t.Error("Google translation body lost placeholder markup or entity escaping")
			}
			translations = append(translations, map[string]string{"translatedText": `Tere &amp; <span translate="no"> 0 </span>`})
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"data": map[string]any{"translations": translations}})
	}))
	defer srv.Close()
	provider, err := google.New(google.Config{APIKey: "fixture", BaseURL: srv.URL})
	if err != nil {
		t.Fatal(err)
	}
	texts := make([]string, 129)
	for index := range texts {
		texts[index] = "Go & {{name}}"
	}
	result, err := provider.Translate(t.Context(), translation.Request{Texts: texts, TargetLang: "et", SourceLang: "en", Protect: []string{"{{name}}"}})
	if err != nil || len(result.Translations) != len(texts) || result.Translations[0].Text != "Tere &  {{name}} " || result.Translations[0].DetectedSourceLang != "en" {
		t.Fatalf("Google translation did not map its ordered batches and moved placeholder whitespace: %v", err)
	}
	usage, err := provider.Usage(t.Context())
	if err != nil || usage.Count != int64(len(texts)*len(texts[0])) || usage.Limit != nil {
		t.Fatalf("Google local usage counter changed: %v", err)
	}
	languages, err := provider.Languages(t.Context(), translation.Source)
	if err != nil || len(languages) != 1 || languages[0].Code != "et" || languages[0].Name != "et" {
		t.Fatalf("Google language names were not normalized: %v", err)
	}
}

func TestGoogleTranslationUTF16UsageAndNullishValues(t *testing.T) {
	text := strings.Repeat("👋", 5_000)
	var calls atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodGet {
			_, _ = w.Write([]byte(`{"data":{"languages":[{"language":"de","name":""},{"language":"en"}]}}`))
			return
		}
		var request struct{ Q []string }
		if json.NewDecoder(r.Body).Decode(&request) != nil {
			t.Error("could not read the Google translation batch")
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		call := calls.Add(1)
		want := map[int32]int{1: 2, 2: 1}[call]
		if len(request.Q) != want {
			t.Error("Google translation did not batch by original UTF-16 units")
		}
		rows := make([]map[string]string, len(request.Q))
		for index := range rows {
			rows[index] = map[string]string{"translatedText": "", "detectedSourceLanguage": ""}
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"data": map[string]any{"translations": rows}})
	}))
	defer server.Close()
	provider, err := google.New(google.Config{BaseURL: server.URL, APIKey: "go-fixture"})
	if err != nil {
		t.Fatal(err)
	}
	result, err := provider.Translate(t.Context(), translation.Request{
		Texts: []string{text, text, text}, TargetLang: "de", SourceLang: "en",
	})
	if err != nil || len(result.Translations) != 3 || calls.Load() != 2 {
		t.Fatalf("Google translation empty wire values or batch count changed: %v", err)
	}
	for _, row := range result.Translations {
		if row.Text != "" || row.DetectedSourceLang != "" {
			t.Fatal("Google translation replaced an explicitly empty upstream value")
		}
	}
	usage, err := provider.Usage(t.Context())
	if err != nil || usage.Count != 30_000 || usage.Limit != nil {
		t.Fatalf("Google translation did not count UTF-16 units: %v", err)
	}
	for _, kind := range []translation.LanguageType{translation.Source, translation.Target} {
		languages, err := provider.Languages(t.Context(), kind)
		if err != nil || len(languages) != 2 || languages[0].Name != "" || languages[1].Name != "en" {
			t.Fatalf("Google language names did not preserve empty and absent values: %v", err)
		}
	}
}

func TestDeepLOrderedBatchesAndDefaults(t *testing.T) {
	var calls atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var request struct {
			Text      []string
			Formality string
			Model     string `json:"model_type"`
		}
		if r.URL.Path != "/v2/translate" || r.Header.Get("Authorization") != "DeepL-Auth-Key go-deepl-env:fx" ||
			json.NewDecoder(r.Body).Decode(&request) != nil {
			t.Error("DeepL did not select configured credentials or endpoint")
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		call := calls.Add(1)
		if call <= 2 && (request.Formality != "more" || request.Model != "quality_optimized") ||
			call == 3 && (request.Formality != "" || request.Model != "") {
			t.Error("DeepL request settings did not follow default and per-request precedence")
		}
		want := map[int32]int{1: 50, 2: 1, 3: 1}[call]
		if len(request.Text) != want {
			t.Error("DeepL request changed its batch size")
		}
		rows := make([]map[string]string, len(request.Text))
		for index, item := range request.Text {
			rows[index] = map[string]string{"text": item, "detected_source_language": "EN"}
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"translations": rows})
	}))
	defer server.Close()
	t.Setenv("DEEPL_API_KEY", "go-deepl-env:fx")
	t.Setenv("DEEPL_BASE_URL", server.URL)
	provider, err := deepl.New(deepl.Config{DefaultFormality: "more", DefaultModelType: "quality_optimized"})
	if err != nil {
		t.Fatal(err)
	}
	result, err := provider.Translate(t.Context(), translation.Request{})
	if err != nil || result.Translations == nil || len(result.Translations) != 0 || calls.Load() != 0 {
		t.Fatalf("DeepL made a request for an empty batch: %v", err)
	}
	texts := make([]string, 51)
	for index := range texts {
		texts[index] = fmt.Sprintf("go-input-%d & <unchanged>", index)
	}
	result, err = provider.Translate(t.Context(), translation.Request{Texts: texts, TargetLang: "DE"})
	if err != nil || len(result.Translations) != len(texts) || calls.Load() != 2 {
		t.Fatalf("DeepL split or joined the text batches incorrectly: %v", err)
	}
	for index, row := range result.Translations {
		if row.Text != texts[index] || row.DetectedSourceLang != "EN" {
			t.Fatal("DeepL reordered unprotected inputs or changed their markup")
		}
	}
	if _, err := provider.Translate(t.Context(), translation.Request{Texts: []string{"go-input"}, TargetLang: "DE",
		Formality: "default", ModelType: "latency_optimized"}); err != nil || calls.Load() != 3 {
		t.Fatalf("DeepL did not apply the request overrides: %v", err)
	}
}

func TestTranslationTransportStatusAndCredentialRedaction(t *testing.T) {
	const synthetic = "go-sensitive-fixture"
	var redirected atomic.Int32
	unrelated := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		redirected.Add(1)
		w.WriteHeader(http.StatusUnauthorized)
	}))
	defer unrelated.Close()
	var calls atomic.Int32
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		switch r.URL.Path {
		case "/language/translate/v2":
			w.WriteHeader(http.StatusForbidden)
			_, _ = w.Write([]byte(`{"error":{"message":"denied go-sensitive-fixture"}}`))
		case "/v2/translate":
			w.WriteHeader(456)
			_, _ = w.Write([]byte(`{"message":"quota exhausted go-sensitive-fixture"}`))
		default:
			http.Redirect(w, r, unrelated.URL, http.StatusTemporaryRedirect)
		}
	}))
	defer upstream.Close()
	type configured struct {
		provider translation.Provider
		config   any
		status   int
	}
	googleConfig := google.Config{APIKey: synthetic, BaseURL: upstream.URL}
	googleProvider, err := google.New(googleConfig)
	if err != nil {
		t.Fatal(err)
	}
	deeplConfig := deepl.Config{APIKey: synthetic, BaseURL: upstream.URL}
	deeplProvider, err := deepl.New(deeplConfig)
	if err != nil {
		t.Fatal(err)
	}
	for _, configuration := range []configured{{googleProvider, googleConfig, http.StatusForbidden}, {deeplProvider, deeplConfig, 456}} {
		t.Run(configuration.provider.Name(), func(t *testing.T) {
			encoded, marshalErr := json.Marshal(configuration.config)
			if marshalErr != nil || strings.Contains(string(encoded)+fmt.Sprintf("%+v %#v %+v %#v", configuration.config,
				configuration.config, configuration.provider, configuration.provider), synthetic) {
				t.Fatal("a translation configuration or provider exposed a credential")
			}
			previous := calls.Load()
			_, err := configuration.provider.Translate(t.Context(), translation.Request{Texts: []string{"go-input"}, TargetLang: "de"})
			var status *vendorwire.Failure
			if !errors.As(err, &status) || status.Status != configuration.status || strings.Contains(err.Error(), synthetic) || calls.Load() != previous+1 {
				t.Fatal("translation changed the upstream status, exposed upstream content, or retried a permanent failure")
			}
			if configuration.status == 456 && !errors.Is(err, translation.ErrQuota) {
				t.Fatal("DeepL did not classify exhausted quota")
			}
			if _, err = configuration.provider.Languages(t.Context(), translation.Source); !errors.As(err, &status) || status.Status != 307 || redirected.Load() != 0 {
				t.Fatal("translation followed a redirect or lost its safe status")
			}
		})
	}
	service := secrets.New(&bond.Registry{})
	if err := service.Register(append(google.SecretDefinitions(), deepl.SecretDefinitions()...)...); err != nil {
		t.Fatal(err)
	}
	if definitions := service.Definitions(nil); len(definitions) != 2 || definitions[0].Key != "DEEPL_API_KEY" || definitions[1].Key != "GOOGLE_TRANSLATE_API_KEY" {
		t.Fatal("the caller-owned secrets service did not report both required declarations")
	}
}

func TestTranslationLanguagesLive(t *testing.T) {
	if os.Getenv("MOLECULE_TEST_LIVE_LOOKUPS") != "1" {
		t.Skip("set MOLECULE_TEST_LIVE_LOOKUPS=1 for language capability verification")
	}
	for _, vendor := range []struct {
		name, key, target string
		configure         func(string) (translation.Provider, error)
	}{
		{"deepl", "DEEPL_API_KEY", "DE", func(key string) (translation.Provider, error) { return deepl.New(deepl.Config{APIKey: key}) }},
		{"google", "GOOGLE_TRANSLATE_API_KEY", "de", func(key string) (translation.Provider, error) { return google.New(google.Config{APIKey: key}) }},
	} {
		t.Run(vendor.name, func(t *testing.T) {
			key := os.Getenv(vendor.key)
			if key == "" {
				t.Skip("credential binding is absent")
			}
			provider, err := vendor.configure(key)
			if err != nil {
				t.Fatal("live translation configuration is invalid")
			}
			languages, err := provider.Languages(t.Context(), translation.Target)
			if err != nil {
				t.Fatalf("live translation language lookup failed: %v", err)
			}
			for _, language := range languages {
				if language.Code == vendor.target && language.Name != "" {
					return
				}
			}
			t.Fatal("live vendor did not list the supported target language")
		})
	}
}

func TestTranslationVendorsLive(t *testing.T) {
	if os.Getenv("MOLECULE_TEST_LIVE_LOOKUPS") != "1" {
		t.Skip("set MOLECULE_TEST_LIVE_LOOKUPS=1 for bounded translation verification")
	}
	for _, fixture := range []struct {
		name, binding, target string
		configure             func(string) (translation.Provider, error)
	}{
		{"deepl", "DEEPL_API_KEY", "DE", func(key string) (translation.Provider, error) { return deepl.New(deepl.Config{APIKey: key}) }},
		{"google", "GOOGLE_TRANSLATE_API_KEY", "de", func(key string) (translation.Provider, error) { return google.New(google.Config{APIKey: key}) }},
	} {
		t.Run(fixture.name, func(t *testing.T) {
			t.Parallel()
			key := os.Getenv(fixture.binding)
			if key == "" {
				t.Skip("credential binding is absent")
			}
			provider, err := fixture.configure(key)
			if err != nil {
				t.Fatal("live translation configuration is invalid")
			}
			result, err := provider.Translate(t.Context(), translation.Request{
				Texts: []string{"Good morning, go-fixture"}, TargetLang: fixture.target, Protect: []string{"go-fixture"},
			})
			if fixture.name == "deepl" && errors.Is(err, translation.ErrQuota) {
				var failure *vendorwire.Failure
				if errors.As(err, &failure) {
					t.Fatalf("DeepL translation quota is exhausted (HTTP %d)", failure.Status)
				}
				t.Fatal("DeepL translation quota is exhausted")
			}
			if err != nil || len(result.Translations) != 1 || !strings.Contains(result.Translations[0].Text, "go-fixture") || result.Translations[0].DetectedSourceLang == "" {
				t.Fatalf("live translation failed its single-text contract: %v", err)
			}
		})
	}
}

func TestDeepLUsageLive(t *testing.T) {
	if os.Getenv("MOLECULE_TEST_LIVE_LOOKUPS") != "1" {
		t.Skip("set MOLECULE_TEST_LIVE_LOOKUPS=1 for the DeepL usage verification")
	}
	key := os.Getenv("DEEPL_API_KEY")
	if key == "" {
		t.Skip("credential binding is absent")
	}
	provider, err := deepl.New(deepl.Config{APIKey: key})
	if err != nil {
		t.Fatal("live DeepL usage configuration is invalid")
	}
	usage, err := provider.Usage(t.Context())
	if err != nil || usage.Count < 0 || usage.Limit == nil || *usage.Limit < 0 {
		t.Fatalf("live DeepL usage did not match the contract: %v", err)
	}
}
