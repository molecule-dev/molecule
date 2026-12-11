package bergamot

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/core/translation"
)

type fixtureEngine struct {
	run    func(Batch) ([]string, error)
	closed atomic.Bool
}

func (e *fixtureEngine) Translate(_ context.Context, input Batch) ([]string, error) {
	return e.run(input)
}

func (e *fixtureEngine) Close() error {
	e.closed.Store(true)
	return nil
}

func makeRecords() ([]Record, map[string]string) {
	var catalog []Record
	bodies := make(map[string]string)
	for _, pair := range [][3]string{{"es", "en", "2.1"}, {"en", "de", "2.2"}, {"en", "de", "3.1"}} {
		for _, role := range []string{"model", "lex", "vocab"} {
			file := "go-pair/" + strings.Join(pair[:], "-") + "-" + role
			bodies[file] = "go-fixture-" + file
			sum := sha256.Sum256([]byte(bodies[file]))
			catalog = append(catalog, Record{From: pair[0], To: pair[1], Version: pair[2], Role: role,
				Attachment: Attachment{SHA256: hex.EncodeToString(sum[:]), Size: int64(len(bodies[file])), Location: file}})
		}
	}
	return catalog, bodies
}

func TestBergamotVerifiedModelPivotAndHTMLFallback(t *testing.T) {
	catalog, files := makeRecords()
	var downloaded atomic.Int64
	var listCalls atomic.Int64
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/go-translation-records" {
			listCalls.Add(1)
			_ = json.NewEncoder(w).Encode(map[string][]Record{"data": catalog})
			return
		}
		data, found := files[strings.TrimPrefix(r.URL.Path, "/")]
		if !found {
			w.WriteHeader(http.StatusNotFound)
			return
		}
		downloaded.Add(1)
		_, _ = io.WriteString(w, data)
	}))
	defer server.Close()
	var steps int
	engine := &fixtureEngine{run: func(batch Batch) ([]string, error) {
		steps++
		if len(batch.Models) != 2 || batch.Models[0].Key != "es-en@2.1" || batch.Models[1].Key != "en-de@2.2" {
			t.Fatalf("Bergamot used incompatible or incomplete model versions: %+v", batch.Models)
		}
		for _, model := range batch.Models {
			weights, err := os.ReadFile(model.Files["model"])
			if err != nil || !strings.HasPrefix(string(weights), "go-fixture-") {
				t.Fatal("Bergamot passed an unverified model to the engine")
			}
		}
		switch steps {
		case 1:
			if batch.HTML || len(batch.Texts) != 2 || !strings.Contains(batch.Texts[0], "⟦0⟧") || !strings.Contains(batch.Texts[1], "⟦0⟧") {
				t.Fatal("plain translation did not mask repeated caller substrings")
			}
			return []string{"Hallo ⟦0⟧.", "Verloren"}, nil
		case 2:
			if !batch.HTML || len(batch.Texts) != 1 || !strings.Contains(batch.Texts[0], `<x id="0"></x>`) {
				t.Fatal("only the dropped placeholder should retry as protected HTML")
			}
			return []string{`Lesen Sie <x id="0"></x> &amp; weiter.`}, nil
		default:
			return []string{`Lesen <x id="0"></x>.`}, nil
		}
	}}
	p, err := New(Config{CacheDir: filepath.Join(t.TempDir(), "go-bergamot"), RecordsURL: server.URL + "/go-translation-records",
		AttachmentsURL: server.URL, Engine: engine})
	if err != nil {
		t.Fatal(err)
	}
	result, err := p.Translate(t.Context(), translation.Request{
		SourceLang: "ES-es", TargetLang: "DE", Texts: []string{"Hola {{name}}.", "Leer {{name}} & seguir."}, Protect: []string{"{", "{{name}}"},
	})
	if err != nil || len(result.Translations) != 2 || result.Translations[0].Text != "Hallo {{name}}." ||
		result.Translations[1].Text != "Lesen Sie {{name}} & weiter." || result.Translations[0].DetectedSourceLang != "es" {
		t.Fatalf("protected pivot translation did not preserve text and entities: %+v %v", result, err)
	}
	_, err = p.Translate(t.Context(), translation.Request{
		SourceLang: "es", TargetLang: "de", TagHandling: "html", Texts: []string{`<p>Leer {{name}}.</p>`}, Protect: []string{"{{name}}"},
	})
	if err != nil || downloaded.Load() != 6 || listCalls.Load() != 1 {
		t.Fatalf("Bergamot did not reuse verified cached models: %v %d %d", err, downloaded.Load(), listCalls.Load())
	}
	names, err := p.Languages(t.Context(), translation.Target)
	if err != nil || len(names) != 2 || names[0].Code != "de" || names[1].Code != "en" {
		t.Fatalf("Bergamot did not list pivot-compatible target languages: %+v %v", names, err)
	}
	if err := p.Close(); err != nil || !engine.closed.Load() {
		t.Fatalf("closing Bergamot left the engine running: %v", err)
	}
}

func TestBergamotRejectsCorruptModelAndUnknownTargetRules(t *testing.T) {
	if !MatchesServer("env.appinfo.OS == 'Linux' && env.channel == 'release'") ||
		!MatchesServer("env.appinfo.OS == 'Android' || env.channel != 'nightly'") ||
		MatchesServer("env.appinfo.OS == 'Android'") || MatchesServer("env.futureFlag != 'custom'") ||
		MatchesServer("env.channel == 'release' && true") {
		t.Fatal("Firefox targeting rule evaluation selected the wrong model audience")
	}
	catalog, _ := makeRecords()
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/go-records" {
			_ = json.NewEncoder(w).Encode(map[string][]Record{"data": catalog})
		} else {
			_, _ = io.WriteString(w, "go-corrupt")
		}
	}))
	defer server.Close()
	engine := &fixtureEngine{run: func(Batch) ([]string, error) {
		t.Fatal("unverified model file reached the engine")
		return nil, ErrEngine
	}}
	p, err := New(Config{CacheDir: t.TempDir(), RecordsURL: server.URL + "/go-records", AttachmentsURL: server.URL, Engine: engine})
	if err != nil {
		t.Fatal(err)
	}
	req := translation.Request{TargetLang: "de", Texts: []string{"Go fixture"}}
	if _, err := p.Translate(t.Context(), req); !errors.Is(err, ErrHash) {
		t.Fatalf("corrupt model did not fail hash checking: %v", err)
	}
	req.TargetLang = "ja"
	if _, err := p.Translate(t.Context(), req); !errors.Is(err, ErrModel) {
		t.Fatalf("unsupported language pair was not rejected: %v", err)
	}
}

func TestLiveBergamotGermanTranslation(t *testing.T) {
	if os.Getenv("MOLECULE_TEST_BERGAMOT") != "1" {
		t.Skip("requires permission to use the pinned public Firefox translation runtime and models")
	}
	ctx, cancel := context.WithTimeout(t.Context(), 3*time.Minute)
	defer cancel()
	cache := os.Getenv("MOLECULE_TEST_BERGAMOT_CACHE")
	if cache == "" {
		cache = filepath.Join(t.TempDir(), "go-bergamot")
	}
	p, err := New(Config{CacheDir: cache})
	if err != nil {
		t.Fatal(err)
	}
	defer p.Close()
	out, err := p.Translate(ctx, translation.Request{
		SourceLang: "en", TargetLang: "de", Texts: []string{"Good morning.", "Hello, {{name}}!"}, Protect: []string{"{{name}}"},
	})
	if err != nil || len(out.Translations) != 2 {
		t.Fatalf("real Firefox WASM translation could not run: %v", err)
	}
	if !strings.Contains(strings.ToLower(out.Translations[0].Text), "morgen") || !strings.Contains(out.Translations[1].Text, "{{name}}") ||
		out.Translations[0].DetectedSourceLang != "en" {
		t.Fatalf("wrong German translation or lost placeholder: %s", fmt.Sprint(out.Translations))
	}
	usage, err := p.Usage(ctx)
	if err != nil || usage.Count != int64(len("Good morning.")+len("Hello, {{name}}!")) || usage.Limit != nil {
		t.Fatal("local translation usage did not match the input")
	}
}
