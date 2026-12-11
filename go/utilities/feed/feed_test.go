package feed

import (
	"context"
	"encoding/json"
	"encoding/xml"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func TestTypeScriptFeedWire(t *testing.T) {
	raw, err := os.ReadFile("testdata/typescript.json")
	var expected map[Format]string
	if err != nil || json.Unmarshal(raw, &expected) != nil || len(expected) != 3 {
		t.Fatal("TypeScript feed wire fixture is missing or invalid")
	}
	summary, content, length, duration := "Go & RSS", "<p>Go example</p>", int64(42), 100.0
	value := Feed{
		Title: "Go example & news", Link: "https://example.test/go?a=1&b=2", Description: "Go with Molecule.",
		FeedURL: "https://example.test/go.rss", Language: "en", UpdatedAt: time.Date(2026, 12, 7, 12, 0, 0, 0, time.UTC),
		Authors: []Author{{Name: "Go Author", Email: "go@example.test"}},
		Items: []Item{{ID: "go-one", Title: "Go <sample>", Summary: &summary, Content: &content, Categories: []string{"Go"},
			PublishedAt: time.Date(2026, 12, 5, 7, 15, 0, 0, time.UTC),
			Enclosures:  []Enclosure{{URL: "https://example.test/go.mp3", Length: &length, DurationSeconds: &duration}}}},
	}
	serializers := map[Format]func(Feed, Options) ([]byte, error){RSS2: SerializeRSS2, Atom1: SerializeAtom1, JSONFeed: SerializeJSONFeed}
	for format, want := range expected {
		got, err := serializers[format](value, Options{})
		if err != nil || string(got) != want {
			t.Errorf("%s differs from the TypeScript feed output: %v\n%s\nwant:\n%s", format, err, got, want)
		}
	}
}

func TestPublicFeedFormattingAndErrors(t *testing.T) {
	when := time.Date(2026, 12, 7, 11, 45, 59, 200_000_000, time.FixedZone("go-east", 2*60*60))
	if FormatISO(when) != "2026-12-07T09:45:59.200Z" || FormatRFC822(when) != "Mon, 07 Dec 2026 09:45:59 GMT" ||
		FormatDuration(3601.8) != "01:00:01" || !LooksLikeHTTPURL(" HTTPS://example.test/go ") || LooksLikeHTTPURL("ftp://example.test/go") {
		t.Fatal("feed dates, durations or HTTP identifier helpers changed")
	}
	if got := EscapeURL(" https://example.test/go?a=1&b=2 "); got != "https://example.test/go?a=1&amp;b=2" ||
		EscapeAttribute("go 'item'") != "go &apos;item&apos;" || Indent("go-first\n\ngo-last", 2) != "  go-first\n\n  go-last" {
		t.Fatal("feed text and attributes were not formatted as requested")
	}
	var invalid *SerializeError
	_, err := SerializeAtom1(Feed{Title: "go-feed"}, Options{})
	if !errors.Is(err, ErrInput) || !errors.As(err, &invalid) || invalid.Format != Atom1 || invalid.Message != "feed.link is required" {
		t.Fatal("serialization error lost the requested format or missing field")
	}
	var invalidBody *ParseError
	_, err = Parse([]byte(`{`), ParseOptions{})
	if !errors.Is(err, ErrParse) || !errors.As(err, &invalidBody) || invalidBody.Format != JSONFeed {
		t.Fatal("parse error lost its detected format")
	}
	_, err = Parse([]byte("go-unclassified"), ParseOptions{})
	if !errors.As(err, &invalidBody) || invalidBody.Format != "" {
		t.Fatal("unclassified parse error reported a format that was not detected")
	}
	if value, err := FormatPodcastDuration(61.5); err != nil || value != "01:01" {
		t.Fatal("podcast duration did not use the short layout")
	}
	if _, err := FormatPodcastDuration(-1); !errors.Is(err, ErrInput) {
		t.Fatal("podcast duration accepted a negative value")
	}
}

func TestFeedLoaderFailureRemainsAnEmpty503(t *testing.T) {
	var shouldFail atomic.Bool
	shouldFail.Store(true)
	var failed atomic.Int32
	loader := func() {
		if shouldFail.Load() {
			panic("go fixture loader panic")
		}
	}
	report := func(err error) {
		if !errors.Is(err, errLoader) {
			t.Error("loader did not report a sanitized failure")
		}
		failed.Add(1)
		panic("go fixture callback panic")
	}
	feedHandler, err := NewHandler(HandlerOptions{
		Load: func(context.Context) (Feed, error) {
			loader()
			return Feed{Title: "go-recovered", Link: "https://example.test", Description: "go fixture"}, nil
		}, OnError: report,
	})
	if err != nil {
		t.Fatal(err)
	}
	podcastHandler, err := NewPodcastHandler(PodcastHandlerOptions{
		Load: func(context.Context, string) (*Podcast, error) {
			loader()
			return &Podcast{Title: "go-recovered", Link: "https://example.test", Description: "go fixture"}, nil
		}, OnError: report,
	})
	if err != nil {
		t.Fatal(err)
	}
	for _, handler := range []http.Handler{feedHandler, podcastHandler} {
		request := httptest.NewRequest(http.MethodGet, "/go-feed.rss", nil)
		request.SetPathValue("id", "go-podcast")
		response := httptest.NewRecorder()
		handler.ServeHTTP(response, request)
		if response.Code != http.StatusServiceUnavailable || response.Body.Len() != 0 {
			t.Fatal("failed feed request returned a nonempty response or wrong status")
		}
	}
	if failed.Load() != 2 {
		t.Fatal("error reporter did not receive both independent failures")
	}
	shouldFail.Store(false)
	response := httptest.NewRecorder()
	feedHandler.ServeHTTP(response, httptest.NewRequest(http.MethodGet, "/go-feed.rss", nil))
	if response.Code != http.StatusOK || !strings.Contains(response.Body.String(), "go-recovered") {
		t.Fatal("failed feed load blocked future requests")
	}
}

func TestFeedFormats(t *testing.T) {
	title, content, summary := `Go <news> & "audio"`, `<p>go ]]> & live</p>`, ""
	length, duration, explicit, episode, plain := int64(42), 3661.5, false, 1, false
	when := time.Date(2026, 12, 7, 11, 45, 59, 0, time.FixedZone("go-east", 2*60*60))
	value := Feed{Title: title, Link: "https://example.test/go?a=1&b=2", Description: "Go feed.", FeedURL: "https://example.test/go.rss", Language: "en", UpdatedAt: when,
		ImageURL: "https://example.test/go.png", Itunes: &ChannelItunes{Owner: &Owner{"Go", "go@example.test"}, Explicit: &explicit, Categories: []string{"Tech & Science"}},
		Items: []Item{{ID: "https://example.test/go/episode", Title: "Go episode", Link: "java\nscript:alert(1)", Content: &content, Summary: &summary,
			Authors: []Author{{Name: "Go Author"}}, Categories: []string{"Go"}, PublishedAt: when,
			Enclosures: []Enclosure{{URL: "https://example.test/go.mp3?x=1&y=2", Length: &length, DurationSeconds: &duration}},
			Itunes:     &ItemItunes{DurationSeconds: &duration, Episode: &episode}},
			{ID: "go-plain", Title: "Go plain", Content: &content, ContentIsHTML: &plain}}}
	for _, tc := range []struct {
		format Format
		tags   []string
	}{
		{RSS2, []string{`<rss version="2.0"`, `xmlns:itunes=`, `<itunes:duration>01:01:01</itunes:duration>`, `<itunes:explicit>false</itunes:explicit>`,
			`<itunes:category text="Tech &amp; Science"/>`, `<pubDate>Mon, 07 Dec 2026 09:45:59 GMT</pubDate>`,
			`<dc:creator>Go Author</dc:creator>`, `<guid isPermaLink="true">`, `<description><![CDATA[]]></description>`, `]]]]><![CDATA[>`, `<link>about:blank</link>`}},
		{Atom1, []string{`<feed xmlns="http://www.w3.org/2005/Atom" xml:lang="en">`, `<updated>2026-12-07T09:45:59.000Z</updated>`,
			`<link rel="alternate" href="about:blank"/>`, `<content type="html"><![CDATA[`, `<content type="text">&lt;p&gt;`, `<category term="Go"/>`}},
	} {
		data, err := Serialize(value, tc.format, Options{})
		if err != nil {
			t.Fatal(err)
		}
		for _, substring := range tc.tags {
			if !strings.Contains(string(data), substring) {
				t.Errorf("%s is missing %q", tc.format, substring)
			}
		}
		if strings.Contains(string(data), "alert(1)") {
			t.Fatal("an unsafe URL escaped normalization")
		}
		decoder := xml.NewDecoder(strings.NewReader(string(data)))
		for {
			_, err := decoder.Token()
			if errors.Is(err, io.EOF) {
				break
			}
			if err != nil {
				t.Fatalf("%s is invalid XML: %v", tc.format, err)
			}
		}
	}
	data, err := Serialize(value, JSONFeed, Options{})
	var document jsonDocument
	if err != nil || json.Unmarshal(data, &document) != nil || document.Title != title || len(document.Items) != 2 ||
		document.Items[0].URL != "about:blank" || *document.Items[0].ContentHTML != content || *document.Items[0].Summary != "" ||
		*document.Items[1].ContentText != content || *document.Items[0].Attachments[0].Duration != duration || document.Items[0].Attachments[0].MIMEType != "application/octet-stream" {
		t.Fatal("JSON Feed 1.1 wire contract failed")
	}
	if _, err := Serialize(Feed{Title: "go-empty", Link: "https://example.test"}, RSS2, Options{}); !errors.Is(err, ErrInput) {
		t.Fatal("RSS accepted a channel without its required description")
	}
	if body, err := Serialize(Feed{Title: "go-empty", Link: "https://example.test"}, JSONFeed, Options{}); err != nil || !strings.Contains(string(body), `"items":[]`) {
		t.Fatal("an empty feed must contain an empty items array")
	}
	injected := `<?xml version="1.0"?><untrusted>`
	if _, err := Serialize(value, Atom1, Options{Declaration: &injected}); !errors.Is(err, ErrInput) {
		t.Fatal("XML declaration accepted appended markup")
	}
	if escaped := EscapeXML(`&<>"'` + "\x00"); escaped != `&amp;&lt;&gt;&quot;&apos;` {
		t.Fatal("XML control characters or delimiters did not escape")
	}
}

func TestFeedHTTPCache(t *testing.T) {
	now := time.Date(2026, 12, 7, 13, 30, 0, 0, time.UTC)
	var loads, failures atomic.Int32
	var fail atomic.Bool
	handler, err := NewHandler(HandlerOptions{Clock: func() time.Time { return now }, Extensions: map[string]Format{"xml": RSS2},
		Load: func(context.Context) (Feed, error) {
			loads.Add(1)
			if fail.Load() {
				return Feed{}, errors.New("provider rejected feed")
			}
			return Feed{Title: "go-feed", Link: "https://example.test", Description: "Go items."}, nil
		}, OnError: func(error) { failures.Add(1) }})
	if err != nil {
		t.Fatal(err)
	}
	request := func(method, name, etag string) *httptest.ResponseRecorder {
		r := httptest.NewRequest(method, "/go-feed."+name, nil)
		if etag != "" {
			r.Header.Set("If-None-Match", etag)
		}
		w := httptest.NewRecorder()
		handler.ServeHTTP(w, r)
		return w
	}
	var wg sync.WaitGroup
	for range 12 {
		wg.Go(func() {
			w := request(http.MethodGet, "RSS", "")
			if w.Code != 200 || w.Header().Get("Content-Type") != RSS2.ContentType() || w.Header().Get("Cache-Control") != "public, max-age=60" || !strings.Contains(w.Body.String(), "go-feed") {
				t.Error("feed endpoint did not serve a complete RSS response")
			}
		})
	}
	wg.Wait()
	wire := request(http.MethodGet, "xml", "")
	if w := request(http.MethodGet, "rss", wire.Header().Get("ETag")); w.Code != 304 || w.Body.Len() != 0 || w.Header().Get("ETag") == "" {
		t.Fatal("conditional request did not return a minimal 304 response")
	}
	if w := request(http.MethodHead, "rss", ""); w.Code != 200 || w.Body.Len() != 0 || w.Header().Get("Content-Length") == "" {
		t.Fatal("HEAD returned a body or lacked the reusable GET metadata")
	}
	if loads.Load() != 1 {
		t.Fatal("concurrent requests and aliases did not share the format cache")
	}
	if w := request(http.MethodGet, "atom", ""); w.Code != 200 || loads.Load() != 2 {
		t.Fatal("each output format must have a separate cache entry")
	}
	if w := request(http.MethodGet, "unknown", ""); w.Code != 404 || w.Body.Len() != 0 {
		t.Fatal("unknown extension did not return an empty 404")
	}
	now = now.Add(61 * time.Second)
	fail.Store(true)
	if w := request(http.MethodGet, "rss", ""); w.Code != 503 || w.Body.Len() != 0 || failures.Load() != 1 {
		t.Fatal("provider failure was cached or leaked into the HTTP response")
	}
	fail.Store(false)
	if w := request(http.MethodGet, "rss", ""); w.Code != 200 || loads.Load() != 4 {
		t.Fatal("feed did not recover when its provider became available")
	}
}
