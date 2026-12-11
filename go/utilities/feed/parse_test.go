package feed

import (
	"encoding/json"
	"errors"
	"os"
	"strings"
	"testing"
)

func TestParseExportedFeeds(t *testing.T) {
	raw, err := os.ReadFile("testdata/typescript.json")
	var fixtures map[Format]string
	if err != nil || json.Unmarshal(raw, &fixtures) != nil || len(fixtures) != 3 {
		t.Fatal("TypeScript feed fixture is missing")
	}
	for format, source := range fixtures {
		doc, err := Parse([]byte(source), ParseOptions{})
		if err != nil || doc.Feed.Format != format || doc.Feed.Title != "Go example & news" || doc.Feed.FeedURL != "https://example.test/go.rss" || len(doc.Items) != 1 {
			t.Fatalf("could not parse TypeScript %s: %v", format, err)
		}
		item := doc.Items[0]
		if item.ID != "go-one" || item.PublishedAt != "2026-12-05T07:15:00.000Z" ||
			item.Content != "<p>Go example</p>" || len(item.Categories) != 1 || item.Categories[0] != "Go" ||
			len(item.Enclosures) != 1 || item.Enclosures[0].Length == nil || *item.Enclosures[0].Length != 42 ||
			item.Enclosures[0].URL != "https://example.test/go.mp3" {
			t.Errorf("unexpected normalized TypeScript %s item: %+v", format, item)
		}
	}
}

func TestReadLegacyAndPodcastFeeds(t *testing.T) {
	rdf := `<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#" xmlns="http://purl.org/rss/1.0/" xmlns:dc="http://purl.org/dc/elements/1.1/">
	<channel><title>Go legacy</title><link>https://example.test/go</link><dc:language>en</dc:language><dc:creator>Go Author</dc:creator></channel>
	<item><title>Go entry</title><description>Go RDF</description><dc:subject>Go</dc:subject><dc:date>2026-12-07T10:00:00+02:00</dc:date></item>
	</rdf:RDF>`
	parsed, err := Parse([]byte(rdf), ParseOptions{Format: RDF1})
	if err != nil || parsed.Feed.Format != RDF1 || parsed.Feed.Author != "Go Author" || parsed.Feed.Language != "en" || len(parsed.Items) != 1 {
		t.Fatalf("legacy RDF metadata did not normalize: %v", err)
	}
	item := parsed.Items[0]
	// Match synthesizeItemId from the upstream TypeScript parser.
	if item.ID != "415893ccad80691af6a583c711325ef32ff0a0a5" || item.PublishedAt != "2026-12-07T08:00:00.000Z" || item.Categories[0] != "Go" {
		t.Fatal("legacy item did not receive its stable identifier and UTC date")
	}
	const podcast = `<rss xmlns:i="http://www.itunes.com/dtds/podcast-1.0.dtd" xmlns:a="http://www.w3.org/2005/Atom"><channel>
	<title>Go podcast</title><a:link rel="self" href="https://example.test/go.rss"/><i:image href="https://example.test/go.png"/>
	<item><guid>go-episode</guid><i:duration>1:02:03</i:duration><i:category text="Technology"/><enclosure url="https://example.test/go.mp3" type="audio/mpeg" length="10"/></item>
	</channel></rss>`
	parsed, err = Parse([]byte(podcast), ParseOptions{})
	if err != nil || parsed.Feed.ImageURL != "https://example.test/go.png" || parsed.Feed.FeedURL != "https://example.test/go.rss" || len(parsed.Items) != 1 {
		t.Fatal("namespace aliases changed the meaning of podcast metadata")
	}
	if e := parsed.Items[0].Enclosures; len(e) != 1 || e[0].DurationSeconds == nil || *e[0].DurationSeconds != 3723 || e[0].Type != "audio/mpeg" || parsed.Items[0].Categories[0] != "Technology" {
		t.Fatal("podcast enclosure did not preserve playback duration and type")
	}
	const oldJSON = `{"title":"Go JSON 1.0","author":{"name":"Go Author"},"items":[{"external_url":"https://example.test/external","content_text":"Go plain", "attachments":[{"url":"https://example.test/go.mp3","duration_in_seconds":0}]},null,1]}`
	parsed, err = Parse([]byte(oldJSON), ParseOptions{ContentType: "application/json"})
	if err != nil || parsed.Feed.Author != "Go Author" || len(parsed.Items) != 1 || parsed.Items[0].ID != "https://example.test/external" || *parsed.Items[0].Enclosures[0].DurationSeconds != 0 {
		t.Fatal("JSON Feed 1.0 singular author or source item semantics changed")
	}
}

func TestParseBoundsAndHTMLPolicy(t *testing.T) {
	for _, source := range []string{"", `{} {}`, `<rss><channel>`, `<!DOCTYPE rss><rss><channel/></rss>`,
		`<rss/><rss/>`, `<rss/> extra`, strings.Repeat(`<rss>`, 130) + strings.Repeat(`</rss>`, 130),
		strings.Repeat(" ", maxFeedSize) + `{"title":"go"}` + strings.Repeat("a", maxFeedSize)} {
		if _, err := Parse([]byte(source), ParseOptions{}); !errors.Is(err, ErrParse) {
			t.Fatal("malformed or over-limit feed passed document validation")
		}
	}
	const embedded = `<p style="color:red" onmouseover="example()">Go <b>formatting</b><a href="javascript:example()">bad</a><a href="https://example.test/go">good</a></p><script>example()</script><style>body{}</style>`
	const clean = `<p>Go <b>formatting</b><a href="#">bad</a><a href="https://example.test/go">good</a></p>`
	if got := SanitizeHTML(embedded); got != clean || SanitizeHTML(got) != got {
		t.Fatalf("sanitization did not preserve safe markup: %s", got)
	}
	const doc = `<feed xmlns="http://www.w3.org/2005/Atom"><title>Go Atom</title><entry><id>go-id</id><content type="xhtml"><div xmlns="http://www.w3.org/1999/xhtml"><b>Go XHTML</b></div></content><summary><![CDATA[` + embedded + `]]></summary></entry></feed>`
	value, err := Parse([]byte(doc), ParseOptions{})
	if err != nil || len(value.Items) != 1 || value.Items[0].Content != "<div><b>Go XHTML</b></div>" || value.Items[0].Summary != clean {
		t.Fatalf("Atom XHTML was lost or bypassed the default policy: %v", err)
	}
	value, err = Parse([]byte(doc), ParseOptions{PreserveUnsafeHTML: true})
	if err != nil || value.Items[0].Summary != embedded {
		t.Fatal("explicit trusted-markup option did not preserve the source")
	}
	if _, err := Parse([]byte(doc), ParseOptions{Format: RSS2}); !errors.Is(err, ErrParse) {
		t.Fatal("an explicit inconsistent format hint did not reject the root")
	}
}
