package xml

import (
	"errors"
	"time"

	"github.com/molecule-dev/molecule/go/core/sitemap"
	"github.com/molecule-dev/molecule/go/utilities/feed"
)

func pick(value *string, fallback string) string {
	if value != nil {
		return *value
	}
	return fallback
}

func rssDate(input sitemap.Date) (string, error) {
	if input == "" {
		return "", nil
	}
	for _, layout := range []string{time.RFC3339Nano, time.DateOnly, time.RFC1123, time.RFC1123Z} {
		if parsed, err := time.Parse(layout, string(input)); err == nil {
			return parsed.UTC().Format("Mon, 02 Jan 2006 15:04:05 GMT"), nil
		}
	}
	return "", errors.New("sitemap: invalid RSS publication date")
}

func (p *Provider) RSS(input sitemap.RSSFeed) ([]byte, error) {
	if input.Title == "" || input.Description == "" || input.Link == "" {
		return nil, errors.New("sitemap: RSS title, description and link are required")
	}
	w := p.document()
	w.open("rss", ` version="2.0"`)
	w.open("channel", "")
	w.element("title", input.Title)
	w.element("description", input.Description)
	w.element("link", input.Link)
	w.element("language", input.Language)
	for _, item := range input.Items {
		date, err := rssDate(item.Published)
		if err != nil {
			return nil, err
		}
		w.open("item", "")
		w.element("title", item.Title)
		w.element("description", item.Description)
		w.element("link", item.Link)
		w.element("pubDate", date)
		w.element("guid", pick(item.GUID, item.Link))
		w.element("author", item.Author)
		for _, category := range item.Categories {
			w.element("category", category)
		}
		w.close("item")
	}
	w.close("channel")
	w.close("rss")
	return []byte(w.String()), nil
}

func atomAuthor(w *writer, value *sitemap.AtomAuthor) {
	if value == nil {
		return
	}
	w.open("author", "")
	w.element("name", value.Name)
	w.element("email", value.Email)
	w.element("uri", value.URI)
	w.close("author")
}

func (p *Provider) Atom(input sitemap.AtomFeed) ([]byte, error) {
	if input.Title == "" || input.Link == "" || input.ID == "" {
		return nil, errors.New("sitemap: Atom title, link and ID are required")
	}
	w := p.document()
	w.open("feed", ` xmlns="http://www.w3.org/2005/Atom"`)
	w.element("title", input.Title)
	w.element("subtitle", input.Subtitle)
	w.empty("link", attribute("href", input.Link))
	w.element("id", input.ID)
	w.element("updated", string(input.Updated))
	atomAuthor(w, input.Author)
	for _, entry := range input.Entries {
		w.open("entry", "")
		w.element("title", entry.Title)
		w.empty("link", attribute("href", entry.Link))
		w.element("id", pick(entry.ID, entry.Link))
		w.element("updated", string(entry.Updated))
		w.element("summary", entry.Summary)
		if entry.Content != "" {
			w.line(`<content type="html">` + feed.EscapeXML(entry.Content) + `</content>`)
		}
		atomAuthor(w, entry.Author)
		for _, category := range entry.Categories {
			w.empty("category", attribute("term", category))
		}
		w.close("entry")
	}
	w.close("feed")
	return []byte(w.String()), nil
}
