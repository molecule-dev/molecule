package bergamot

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/core/translation"
)

func TestBergamotMatchesPublishedCPUTranslation(t *testing.T) {
	reference, cached := os.Getenv("MOLECULE_TEST_BERGAMOT_NODE_DIR"), os.Getenv("MOLECULE_TEST_BERGAMOT_CACHE")
	if reference == "" || cached == "" {
		t.Skip("requires the published Bergamot package and verified Firefox CPU assets")
	}
	if !filepath.IsAbs(reference) || !filepath.IsAbs(cached) {
		t.Fatal("use absolute fixture paths for the reference package and the Bergamot cache")
	}
	wasm := filepath.Join(cached, "runtime", "bergamot-"+RuntimeVersion+".wasm")
	glue := filepath.Join(cached, "runtime", "bergamot-"+RuntimeVersion+".js")
	if !validFile(wasm, wasmHash, 0) || !validFile(glue, glueHash, 0) {
		t.Fatal("the reference runtime failed its pinned Firefox checksums")
	}
	catalogHash := sha256.Sum256([]byte(DefaultRecordsURL))
	catalog, err := os.ReadFile(filepath.Join(cached, "records-"+hex.EncodeToString(catalogHash[:])+".json"))
	if err != nil {
		t.Fatal("could not read the cached Firefox model catalog")
	}
	records, err := parseRecords(catalog)
	if err != nil {
		t.Fatal("could not parse the cached Firefox model catalog")
	}
	model, found := selectModel(records, "en", "de")
	if !found {
		t.Fatal("the catalog is missing its English to German model")
	}
	attachments := make(map[string]string)
	for _, file := range model.files {
		filename := filepath.Join(cached, "models", file.SHA256[:2], file.SHA256)
		if !validFile(filename, file.SHA256, file.Size) {
			t.Fatal("a reference translation model failed its declared checksum")
		}
		attachments["/attachments/"+file.Location] = filename
	}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/records" {
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write(catalog)
			return
		}
		if filename := attachments[r.URL.Path]; filename != "" {
			http.ServeFile(w, r, filename)
			return
		}
		http.NotFound(w, r)
	}))
	t.Cleanup(server.Close)
	provider, err := New(Config{
		CacheDir: t.TempDir(), RecordsURL: server.URL + "/records", AttachmentsURL: server.URL + "/attachments/",
		WASMPath: wasm, GluePath: glue, Workers: 1,
	})
	if err != nil {
		t.Fatal("could not configure the Go Bergamot provider")
	}
	t.Cleanup(func() { _ = provider.Close() })
	const script = `
import assert from 'node:assert/strict';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
const [directory,origin,cacheDir,wasmPath,gluePath] = process.argv.slice(2);
const {createProvider} = await import(pathToFileURL(join(directory,'node_modules','@molecule','api-ai-translation-bergamot','dist','index.js')));
const p = createProvider({cacheDir,recordsUrl:origin+'/records',attachmentsUrl:origin+'/attachments/',wasmPath,gluePath,workers:1});
const plain = await p.translate({targetLang:'de-DE',text:['Good morning.','Hello, {{name}}!'],protect:['{{name}}']});
const markup = await p.translate({sourceLang:'en',targetLang:'de',text:'<strong>Hello, {{name}}!</strong>',protect:['{{name}}'],tagHandling:'html'});
const same = await p.translate({sourceLang:'de',targetLang:'de-DE',text:'Guten Morgen 🌍'});
await assert.rejects(p.translate({sourceLang:'en',targetLang:'qz',text:'Go'}),{code:'UNSUPPORTED_LANGUAGE_PAIR'});
const sources = await p.getSupportedLanguages('source');
const targets = await p.getSupportedLanguages('target');
const usage = await p.getUsage();
process.stdout.write(JSON.stringify({plain,markup,same,sources,targets,usage}));
`
	ctx, cancel := context.WithTimeout(t.Context(), 2*time.Minute)
	defer cancel()
	scriptPath := filepath.Join(t.TempDir(), "go-bergamot-reference.mjs")
	if err := os.WriteFile(scriptPath, []byte(script), 0600); err != nil {
		t.Fatal("could not prepare the published Bergamot worker fixture")
	}
	command := exec.CommandContext(ctx, "node", scriptPath, reference, server.URL, t.TempDir(), wasm, glue)
	command.Dir = reference
	command.Env = []string{"PATH=" + os.Getenv("PATH"), "LANG=C", "NODE_NO_WARNINGS=1"}
	output, err := command.Output()
	var expected struct {
		Plain, Markup, Same translation.Result
		Sources, Targets    []translation.Language
		Usage               translation.Usage
	}
	if err != nil || json.Unmarshal(output, &expected) != nil || len(expected.Plain.Translations) != 2 {
		t.Fatal("the published provider could not translate with the isolated Firefox model fixture")
	}
	for _, check := range []struct {
		name  string
		input translation.Request
		want  translation.Result
	}{
		{"plain", translation.Request{TargetLang: "de-DE", Texts: []string{"Good morning.", "Hello, {{name}}!"}, Protect: []string{"{{name}}"}}, expected.Plain},
		{"markup", translation.Request{SourceLang: "en", TargetLang: "de", Texts: []string{"<strong>Hello, {{name}}!</strong>"}, Protect: []string{"{{name}}"}, TagHandling: "html"}, expected.Markup},
		{"same language", translation.Request{SourceLang: "de", TargetLang: "de-DE", Texts: []string{"Guten Morgen 🌍"}}, expected.Same},
	} {
		if result, err := provider.Translate(ctx, check.input); err != nil || !reflect.DeepEqual(result, check.want) {
			t.Fatalf("Go %s translation differed from the published result", check.name)
		}
	}
	if _, err := provider.Translate(ctx, translation.Request{SourceLang: "en", TargetLang: "qz", Texts: []string{"Go"}}); !errors.Is(err, ErrModel) {
		t.Fatal("Go did not reject the unsupported language pair")
	}
	for kind, want := range map[translation.LanguageType][]translation.Language{translation.Source: expected.Sources, translation.Target: expected.Targets} {
		if list, err := provider.Languages(ctx, kind); err != nil || !reflect.DeepEqual(list, want) {
			t.Fatalf("Go %s languages differed from the published catalog", kind)
		}
	}
	if usage, err := provider.Usage(ctx); err != nil || !reflect.DeepEqual(usage, expected.Usage) {
		t.Fatal("Go character usage differed from the published provider")
	}
}
