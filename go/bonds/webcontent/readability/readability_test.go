package readability

import (
	"compress/gzip"
	"compress/zlib"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/andybalholm/brotli"

	"github.com/molecule-dev/molecule/go/core/webcontent"
	"github.com/molecule-dev/molecule/go/infrastructure/bond"
	"github.com/molecule-dev/molecule/go/internal/webfetch"
)

func articleHTML() string {
	return `<html><head><title>Go fixture article</title>
<meta name="description" content="Go description"><base href="https://docs.example.test/guide/"></head>
<body><nav><a href="/go-index">Go index</a></nav><article><h1>Go article</h1>
<p>Go builds and tests applications. ` + strings.Repeat("This sentence belongs to the article and provides context for extracting readable text. ", 12) +
		`</p><p><strong>Go strong text</strong> and <a href="./go-related">Go related</a>.</p>
<p><a href="./go-related">Go repeated</a><a href="mailto:go@example.test">Go mail</a></p>
<table><tr><th>Title</th><th>Status</th></tr><tr><td>Go</td><td>Pass</td></tr></table>
<script>go-ignored-script()</script></article></body></html>`
}

func TestReadableArticleMarkdownTextAndLinks(t *testing.T) {
	client, err := New(Config{})
	if err != nil {
		t.Fatal(err)
	}
	registry := new(bond.Registry)
	if _, err := webcontent.GetProvider(registry); !errors.Is(err, webcontent.ErrProvider) {
		t.Fatal("empty registry did not report a configuration error")
	}
	if err := webcontent.SetProvider(registry, client); err != nil || !webcontent.HasProvider(registry) {
		t.Fatal("could not wire the typed reading bond")
	}
	include := true
	input := webcontent.Source{BaseURL: "https://docs.example.test/go-original", HTML: articleHTML()}
	out, err := webcontent.ExtractContent(t.Context(), registry, input, webcontent.Options{IncludeLinks: &include})
	if err != nil || out.Format != webcontent.Markdown || out.URL != input.BaseURL || out.FinalURL != "" || out.StatusCode != 0 ||
		out.Bytes != len(input.HTML) || !strings.Contains(out.Title, "Go fixture article") || out.Description != "Go description" ||
		!strings.Contains(out.Content, "**Go strong text**") || !strings.Contains(out.Content, "https://docs.example.test/guide/go-related") ||
		strings.Contains(out.Content, "go-ignored-script") || !strings.Contains(out.Content, "|") {
		t.Fatal("readability extraction lost content format, metadata, or safe article structure")
	}
	if out.Links == nil || len(*out.Links) != 2 || (*out.Links)[0].URL != "https://docs.example.test/go-index" ||
		(*out.Links)[1].URL != "https://docs.example.test/guide/go-related" || (*out.Links)[1].Text != "Go related" {
		t.Fatal("links were not collected before extraction or resolved/deduplicated")
	}
	text, err := client.Extract(t.Context(), input, webcontent.Options{Format: webcontent.Text})
	if err != nil || !strings.Contains(text.Content, "Go strong text") || strings.Contains(text.Content, "**") ||
		strings.Contains(text.Content, "go-ignored-script") || text.Links != nil {
		t.Fatal("plain text extraction emitted markup or an unrequested link list")
	}
	blank, err := client.Extract(t.Context(), webcontent.Source{HTML: "<p>Go fallback</p>"}, webcontent.Options{IncludeLinks: &include})
	wire, _ := json.Marshal(blank)
	if err != nil || blank.Content == "" || !strings.Contains(string(wire), `"links":[]`) {
		t.Fatal("explicit link collection should return an empty array")
	}
}

func TestReadableFetchPreservesResponseAndRejectsBrowserMode(t *testing.T) {
	var requests atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		requests.Add(1)
		if r.Header.Get("User-Agent") != "go-readability-fixture" {
			t.Error("configured reading user agent was not sent")
		}
		if r.Header.Get("Accept") != "text/html,application/xhtml+xml,text/*;q=0.9,*/*;q=0.1" {
			t.Error("reading proxy did not negotiate the source representations")
		}
		switch r.URL.Path {
		case "/go-source":
			http.Redirect(w, r, "/go-note", http.StatusFound)
		case "/go-choice":
			http.Redirect(w, r, "/go-note", http.StatusMultipleChoices)
		case "/go-compressed":
			w.Header().Set("Content-Encoding", "gzip, br")
			w.Header().Set("Content-Type", "text/html")
			outer := brotli.NewWriter(w)
			inner := gzip.NewWriter(outer)
			_, _ = io.WriteString(inner, "<p>Go compressed content</p>")
			innerErr, outerErr := inner.Close(), outer.Close()
			if innerErr != nil || outerErr != nil {
				t.Error("could not end the compressed page fixture")
			}
		case "/go-compressed-large":
			w.Header().Set("Content-Encoding", "deflate")
			w.Header().Set("Content-Type", "text/html")
			writer := zlib.NewWriter(w)
			_, _ = io.WriteString(writer, strings.Repeat("go-expanded ", 300))
			if writer.Close() != nil {
				t.Error("could not end the oversized page fixture")
			}
		case "/go-note":
			w.Header().Set("Content-Type", "text/html; charset=utf-8")
			w.WriteHeader(http.StatusServiceUnavailable)
			_, _ = w.Write([]byte("<title>Go retry later</title><article><p>Go retry later</p></article>"))
		case "/go-missing-location":
			w.Header().Set("Content-Type", "text/html")
			w.WriteHeader(http.StatusFound)
			_, _ = w.Write([]byte("<p>Go response without a redirect location</p>"))
		case "/go-json":
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"note":"go structured notice"}`))
		default:
			w.Header().Set("Content-Type", "text/html")
			_, _ = w.Write([]byte(strings.Repeat("x", 300)))
		}
	}))
	defer server.Close()
	client, err := New(Config{UserAgent: "go-readability-fixture", MaxFetchBytes: 120, AllowPrivateNetworks: true})
	if err != nil {
		t.Fatal(err)
	}
	registry := new(bond.Registry)
	if err := webcontent.SetProvider(registry, client); err != nil {
		t.Fatal(err)
	}
	url := server.URL + "/go-source"
	result, err := webcontent.FetchContent(t.Context(), registry, webcontent.Source{URL: url}, webcontent.Options{})
	if err != nil || result.URL != url || result.FinalURL != server.URL+"/go-note" || result.StatusCode != http.StatusServiceUnavailable ||
		result.ContentType != "text/html; charset=utf-8" || !strings.Contains(result.Content, "Go retry later") {
		t.Fatal("reading response lost the requested/final URLs, upstream status or body")
	}
	if _, err := client.Fetch(t.Context(), webcontent.Source{URL: url}, webcontent.Options{Mode: webcontent.Browser}); !errors.Is(err, webcontent.ErrMode) {
		t.Fatal("script-rendered browser mode was incorrectly advertised")
	}
	wait := 1
	if _, err := client.Fetch(t.Context(), webcontent.Source{URL: url}, webcontent.Options{SettleMS: &wait}); !errors.Is(err, webcontent.ErrMode) {
		t.Fatal("raw fetch accepted a browser rendering delay")
	}
	for _, settings := range []webcontent.Options{{Mode: webcontent.Browser}, {SettleMS: &wait}} {
		if _, err := client.Extract(t.Context(), webcontent.Source{HTML: "<p>go note</p>"}, settings); !errors.Is(err, webcontent.ErrMode) {
			t.Fatal("raw extraction accepted browser settings")
		}
	}
	withoutLocation := server.URL + "/go-missing-location"
	result, err = client.Fetch(t.Context(), webcontent.Source{URL: withoutLocation}, webcontent.Options{})
	if err != nil || result.FinalURL != withoutLocation || result.StatusCode != http.StatusFound ||
		!strings.Contains(result.Content, "Go response without a redirect location") {
		t.Fatal("a redirect response without a target did not expose its bounded response body")
	}
	result, err = client.Fetch(t.Context(), webcontent.Source{URL: server.URL + "/go-json"}, webcontent.Options{Format: webcontent.Text})
	if err != nil || result.ContentType != "application/json" || !strings.Contains(result.Content, "go structured notice") {
		t.Fatal("bounded extraction must preserve readable content from non-HTML responses")
	}
	result, err = client.Fetch(t.Context(), webcontent.Source{URL: server.URL + "/go-choice"}, webcontent.Options{})
	if err != nil || result.FinalURL != server.URL+"/go-note" || result.StatusCode != http.StatusServiceUnavailable {
		t.Fatal("a published Readability redirect status did not reach its final response")
	}
	result, err = client.Fetch(t.Context(), webcontent.Source{URL: server.URL + "/go-compressed"}, webcontent.Options{})
	if err != nil || result.Content != "Go compressed content" || result.Bytes != len("<p>Go compressed content</p>") {
		t.Fatal("content encoding changed the extracted article or its recorded byte count")
	}
	_, err = client.Fetch(t.Context(), webcontent.Source{URL: server.URL + "/go-large"}, webcontent.Options{})
	var response *webfetch.Failure
	if !errors.As(err, &response) || response.Code != webfetch.ResponseSize {
		t.Fatal("too large HTTP body reached the parser")
	}
	_, err = client.Fetch(t.Context(), webcontent.Source{URL: server.URL + "/go-compressed-large"}, webcontent.Options{})
	if !errors.As(err, &response) || response.Code != webfetch.ResponseSize {
		t.Fatal("the decoded response exceeded the parser's size limit")
	}
	before := requests.Load()
	markup := `<article><p>Go reads this offline.</p><img src="` + server.URL + `/go-image"><script src="` + server.URL + `/go-script"></script></article>`
	if result, err := client.Extract(t.Context(), webcontent.Source{HTML: markup, BaseURL: server.URL}, webcontent.Options{}); err != nil ||
		!strings.Contains(result.Content, "Go reads this offline.") || requests.Load() != before {
		t.Fatal("HTML extraction requested a linked resource or omitted the article")
	}
	t.Run("published_provider", func(t *testing.T) {
		verifyPublishedReadability(t, server.URL)
	})
}

func verifyPublishedReadability(t *testing.T, address string) {
	t.Helper()
	reference := os.Getenv("MOLECULE_TEST_READABILITY_NODE_DIR")
	if reference == "" {
		t.Skip("requires the published TypeScript Readability package")
	}
	if !filepath.IsAbs(reference) {
		t.Fatal("use an absolute path for the TypeScript Readability fixture")
	}
	const script = `
import assert from 'node:assert/strict';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
const [dir,address] = process.argv.slice(1);
const entry = join(dir,'node_modules','@molecule','api-web-content-readability','dist','index.js');
const {createProvider} = await import(pathToFileURL(entry));
const provider = createProvider({userAgent:'go-readability-fixture',maxFetchBytes:120,allowPrivateNetworks:true});
const source = {url:address+'/go-source'};
const result = await provider.fetch(source);
assert.equal(result.statusCode,503);
assert.equal(result.url,source.url);
assert.equal(result.finalUrl,address+'/go-note');
assert.equal(result.contentType,'text/html; charset=utf-8');
assert.match(result.content,/Go retry later/);
const nonHTML = await provider.fetch({url:address+'/go-json'},{format:'text'});
assert.equal(nonHTML.contentType,'application/json');
assert.match(nonHTML.content,/go structured notice/);
const noRedirect = await provider.fetch({url:address+'/go-missing-location'});
assert.equal(noRedirect.statusCode,302);
assert.equal(noRedirect.finalUrl,address+'/go-missing-location');
const choice = await provider.fetch({url:address+'/go-choice'});
assert.equal(choice.statusCode,503);
assert.equal(choice.finalUrl,address+'/go-note');
const encoded = await provider.fetch({url:address+'/go-compressed'});
assert.equal(encoded.content,'Go compressed content');
assert.equal(encoded.bytes,Buffer.byteLength('<p>Go compressed content</p>'));
await assert.rejects(provider.fetch({url:address+'/go-large'}),/refused rather than read into memory/);
await assert.rejects(provider.fetch({url:address+'/go-compressed-large'}),/refused rather than read into memory/);
for(const options of [{mode:'browser'},{settleMs:1}]) {
  await assert.rejects(provider.fetch(source,options),/never executes|never runs/);
  await assert.rejects(provider.extract({html:'<p>go note</p>'},options),/never executes|never runs/);
}
`
	ctx, cancel := context.WithTimeout(t.Context(), 20*time.Second)
	defer cancel()
	command := exec.CommandContext(ctx, "node", "--input-type=module", "--eval", script, reference, address)
	command.Env = []string{"PATH=" + os.Getenv("PATH")}
	if err := command.Run(); err != nil {
		t.Fatal("the published Readability provider disagreed with the bounded fetch fixture")
	}
}

func TestExtractReadablePortableLimitsAndMetadataOrder(t *testing.T) {
	const fixture = `<head><meta property="og:description" content="First public description"><meta name="description" content="Second description"></head><p>Go fixture words with <a href="/go-related">one related link</a>.</p>`
	maxChars := 5
	out, err := ExtractReadable(t.Context(), fixture, ExtractOptions{BaseURL: "https://example.test/go-entry",
		Format: webcontent.Text, IncludeLinks: true, MaxContentChars: &maxChars})
	if err != nil || out.Description != "First public description" || out.Format != webcontent.Text ||
		!out.Truncated || len(out.Content) != 5 || out.Links == nil || len(*out.Links) != 1 ||
		(*out.Links)[0].URL != "https://example.test/go-related" {
		t.Fatalf("standalone extraction did not follow the metadata or content bounds: %+v, %v", out, err)
	}
	maxChars = 0
	out, err = ExtractReadable(t.Context(), fixture, ExtractOptions{MaxContentChars: &maxChars})
	if err != nil || out.Content != "" || !out.Truncated {
		t.Fatal("the explicit zero-character content budget was ignored")
	}
	maxChars = -1
	if _, err := ExtractReadable(t.Context(), fixture, ExtractOptions{MaxContentChars: &maxChars}); !errors.Is(err, webcontent.ErrInput) {
		t.Fatalf("negative content budget returned %v", err)
	}
}

func TestReadablePublicExampleLive(t *testing.T) {
	if os.Getenv("MOLECULE_TEST_PUBLIC_READABILITY") != "1" {
		t.Skip("requires an opted-in request to the public IANA example site")
	}
	provider, err := New(Config{})
	if err != nil {
		t.Fatal(err)
	}
	const address = "https://example.org/"
	result, err := provider.Fetch(t.Context(), webcontent.Source{URL: address}, webcontent.Options{Format: webcontent.Text})
	if err != nil || result.URL != address || result.FinalURL == "" || result.StatusCode != http.StatusOK ||
		!strings.Contains(result.Title, "Example Domain") || !strings.Contains(result.Content, "This domain") || result.Bytes <= 0 {
		t.Fatalf("public example was not read with the default public-only policy: %v", err)
	}
}
