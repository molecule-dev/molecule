// Package xml generates XML sitemaps and syndicated feeds.
package xml

import (
	"errors"
	"math"
	"slices"
	"strconv"
	"strings"
	"sync"

	"github.com/molecule-dev/molecule/go/core/sitemap"
	"github.com/molecule-dev/molecule/go/utilities/feed"
)

const declaration = `<?xml version="1.0" encoding="UTF-8"?>`
const namespace = `xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"`

type Config struct {
	Pretty        bool
	StylesheetURL string
}

type Provider struct {
	config Config
	mu     sync.Mutex
	urls   []sitemap.URL
}

var _ sitemap.Provider = (*Provider)(nil)

func New(config Config) *Provider { return &Provider{config: config} }

type writer struct {
	strings.Builder
	pretty bool
	depth  int
}

func (w *writer) line(fragment string) {
	if w.pretty {
		if w.Len() > 0 {
			w.WriteByte('\n')
		}
		w.WriteString(strings.Repeat("  ", w.depth))
	}
	w.WriteString(fragment)
}

func (w *writer) open(tag, attributes string) {
	w.line("<" + tag + attributes + ">")
	w.depth++
}

func (w *writer) close(tag string) {
	w.depth--
	w.line("</" + tag + ">")
}

func (w *writer) element(tag, value string) {
	if value != "" {
		w.line("<" + tag + ">" + feed.EscapeXML(value) + "</" + tag + ">")
	}
}

func (w *writer) empty(tag, attrs string) { w.line("<" + tag + attrs + "/>") }

func attribute(key, value string) string {
	return " " + key + `="` + feed.EscapeXML(value) + `"`
}

func (p *Provider) document() *writer {
	w := &writer{pretty: p.config.Pretty}
	w.line(declaration)
	return w
}

func (p *Provider) AddURL(value sitemap.URL) error {
	if value.Location == "" {
		return errors.New("sitemap: page URL is required")
	}
	if value.Priority != nil {
		number := *value.Priority
		if math.IsNaN(number) || number < 0 || number > 1 {
			return errors.New("sitemap: priority must be between zero and one")
		}
		if number == 0 {
			number = 0
		}
		value.Priority = &number
	}
	value.Alternates, value.Images = slices.Clone(value.Alternates), slices.Clone(value.Images)
	p.mu.Lock()
	defer p.mu.Unlock()
	p.urls = append(p.urls, value)
	return nil
}

func (p *Provider) Generate() ([]byte, error) {
	p.mu.Lock()
	urls := p.urls
	p.urls = nil
	p.mu.Unlock()
	w := p.document()
	if p.config.StylesheetURL != "" {
		w.line(`<?xml-stylesheet type="text/xsl"` + attribute("href", p.config.StylesheetURL) + `?>`)
	}
	attrs := " " + namespace
	if slices.ContainsFunc(urls, func(value sitemap.URL) bool { return len(value.Alternates) > 0 }) {
		attrs += ` xmlns:xhtml="http://www.w3.org/1999/xhtml"`
	}
	if slices.ContainsFunc(urls, func(value sitemap.URL) bool { return len(value.Images) > 0 }) {
		attrs += ` xmlns:image="http://www.google.com/schemas/sitemap-image/1.1"`
	}
	w.open("urlset", attrs)
	for _, input := range urls {
		w.open("url", "")
		w.element("loc", input.Location)
		w.element("lastmod", string(input.LastModified))
		w.element("changefreq", string(input.Frequency))
		if input.Priority != nil {
			w.element("priority", strconv.FormatFloat(*input.Priority, 'f', -1, 64))
		}
		for _, alternate := range input.Alternates {
			w.empty("xhtml:link", ` rel="alternate"`+attribute("hreflang", alternate.Language)+attribute("href", alternate.Href))
		}
		for _, image := range input.Images {
			w.open("image:image", "")
			w.element("image:loc", image.Location)
			w.element("image:caption", image.Caption)
			w.element("image:title", image.Title)
			w.close("image:image")
		}
		w.close("url")
	}
	w.close("urlset")
	return []byte(w.String()), nil
}

func (p *Provider) GenerateIndex(locations []string) ([]byte, error) {
	w := p.document()
	w.open("sitemapindex", " "+namespace)
	for _, location := range locations {
		if location == "" {
			return nil, errors.New("sitemap: index entry must have a URL")
		}
		w.open("sitemap", "")
		w.element("loc", location)
		w.close("sitemap")
	}
	w.close("sitemapindex")
	return []byte(w.String()), nil
}
