package xml

import (
	standardxml "encoding/xml"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/molecule-dev/molecule/go/core/sitemap"
	"github.com/molecule-dev/molecule/go/infrastructure/bond"
)

func TestXMLSitemapContract(t *testing.T) {
	registry := new(bond.Registry)
	provider := New(Config{StylesheetURL: "/go-style.xsl?type=html&language=en"})
	if err := bond.Register[sitemap.Provider](registry, sitemap.Category, provider); err != nil {
		t.Fatal("sitemap provider did not register under the core interface")
	}
	bonded, ok := bond.Get[sitemap.Provider](registry, sitemap.Category)
	if !ok {
		t.Fatal("could not retrieve sitemap provider")
	}
	priority := 0.0
	url := sitemap.URL{Location: "https://example.invalid/go-page?sort=up&style=long", LastModified: "2026-12-07", Frequency: sitemap.Daily, Priority: &priority,
		Alternates: []sitemap.Alternate{{Language: "en-US", Href: "https://example.invalid/go-alt"}},
		Images:     []sitemap.Image{{Location: "https://example.invalid/go-img.png", Caption: "<go-caption>", Title: "Go image"}}}
	if err := bonded.AddURL(url); err != nil {
		t.Fatal(err)
	}
	priority = 0.5
	url.Alternates[0].Href = "changed"
	data, err := bonded.Generate()
	want := declaration + `<?xml-stylesheet type="text/xsl" href="/go-style.xsl?type=html&amp;language=en"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:xhtml="http://www.w3.org/1999/xhtml" xmlns:image="http://www.google.com/schemas/sitemap-image/1.1"><url><loc>https://example.invalid/go-page?sort=up&amp;style=long</loc><lastmod>2026-12-07</lastmod><changefreq>daily</changefreq><priority>0</priority><xhtml:link rel="alternate" hreflang="en-US" href="https://example.invalid/go-alt"/><image:image><image:loc>https://example.invalid/go-img.png</image:loc><image:caption>&lt;go-caption&gt;</image:caption><image:title>Go image</image:title></image:image></url></urlset>`
	if err != nil || string(data) != want {
		t.Fatal("sitemap did not match the compact XML contract")
	}
	if blank, err := bonded.Generate(); err != nil || strings.Contains(string(blank), "xhtml:") || strings.Contains(string(blank), "<url>") {
		t.Fatal("successful generation did not drain accumulated pages")
	}
	index, err := bonded.GenerateIndex([]string{"https://example.invalid/go-sitemap.xml"})
	if err != nil || string(index) != declaration+`<sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"><sitemap><loc>https://example.invalid/go-sitemap.xml</loc></sitemap></sitemapindex>` {
		t.Fatal("sitemap index did not preserve root, namespace and child location")
	}
}

func TestXMLFeedContracts(t *testing.T) {
	provider := New(Config{Pretty: true})
	stamp := sitemap.DateAt(time.Date(2026, 12, 7, 22, 0, 0, 0, time.FixedZone("local", 2*3600)))
	rss, err := provider.RSS(sitemap.RSSFeed{Title: "Go news", Link: "https://example.invalid/go-news", Description: "Go update", Language: "en",
		Items: []sitemap.RSSItem{{Title: "Go story", Description: "a & b", Link: "https://example.invalid/go-story", Published: stamp,
			Author: "writer@example.invalid", Categories: []string{"go-release"}}}})
	if err != nil || !strings.Contains(string(rss), "\n    <item>\n") ||
		!strings.Contains(string(rss), `<pubDate>Mon, 07 Dec 2026 20:00:00 GMT</pubDate>`) ||
		!strings.Contains(string(rss), `<description>a &amp; b</description>`) || !strings.Contains(string(rss), `<guid>https://example.invalid/go-story</guid>`) {
		t.Fatal("RSS feed lost indentation, GMT date, escaped description or permalink GUID")
	}
	atom, err := provider.Atom(sitemap.AtomFeed{Title: "Go news", ID: "urn:go:news", Link: "https://example.invalid/go-news", Updated: stamp,
		Author: &sitemap.AtomAuthor{Name: "Go feed author"}, Entries: []sitemap.AtomEntry{{Title: "Go story", Link: "https://example.invalid/go-story", Updated: stamp,
			Content: "<p>Go story</p>", Author: &sitemap.AtomAuthor{Name: "Go entry author"}, Categories: []string{"go-\"release\""}}}})
	if err != nil || !strings.Contains(string(atom), `<id>https://example.invalid/go-story</id>`) || !strings.Contains(string(atom), `<updated>2026-12-07T20:00:00.000Z</updated>`) ||
		!strings.Contains(string(atom), `<content type="html">&lt;p&gt;Go story&lt;/p&gt;</content>`) || !strings.Contains(string(atom), `term="go-&quot;release&quot;"`) ||
		!strings.Contains(string(atom), `<name>Go feed author</name>`) || !strings.Contains(string(atom), `<name>Go entry author</name>`) {
		t.Fatal("Atom feed lost identity, escaped HTML, author scopes or date formatting")
	}
	for _, wire := range [][]byte{rss, atom} {
		var doc struct{ XMLName standardxml.Name }
		if err := standardxml.Unmarshal(wire, &doc); err != nil {
			t.Fatal("generated feed was not valid XML")
		}
	}
}

func TestParallelSitemapPublication(t *testing.T) {
	provider := New(Config{})
	var all sync.WaitGroup
	for range 32 {
		all.Go(func() {
			if err := provider.AddURL(sitemap.URL{Location: "https://example.invalid/go-page"}); err != nil {
				t.Error("concurrent staging URL was rejected")
			}
		})
	}
	first, firstErr := provider.Generate()
	all.Wait()
	second, secondErr := provider.Generate()
	if firstErr != nil || secondErr != nil || strings.Count(string(first), "<url>")+strings.Count(string(second), "<url>") != 32 {
		t.Fatal("publication lost or double-counted concurrently accumulated pages")
	}
}
