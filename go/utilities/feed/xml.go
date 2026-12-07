package feed

import (
	"fmt"
	"math"
	"strconv"
	"strings"
	"time"
)

const (
	atomNS   = "http://www.w3.org/2005/Atom"
	itunesNS = "http://www.itunes.com/dtds/podcast-1.0.dtd"
)

var escape = strings.NewReplacer("&", "&amp;", "<", "&lt;", ">", "&gt;", `"`, "&quot;", "'", "&apos;")

func cleanXML(value string) string {
	return strings.Map(func(r rune) rune {
		if r == '\t' || r == '\n' || r == '\r' || r >= 0x20 && r != 0xfffe && r != 0xffff {
			return r
		}
		return -1
	}, value)
}

func EscapeXML(value string) string { return escape.Replace(cleanXML(value)) }

func WrapCDATA(value string) string {
	return "<![CDATA[" + strings.ReplaceAll(cleanXML(value), "]]>", "]]]]><![CDATA[>") + "]]>"
}

type xmlBuilder struct {
	strings.Builder
	depth  int
	pretty bool
	flat   bool
}

type attr struct{ key, value string }

func (b *xmlBuilder) line(value string) {
	if b.pretty && b.Len() > 0 {
		b.WriteByte('\n')
		if !b.flat {
			b.WriteString(strings.Repeat("  ", b.depth))
		}
	}
	b.WriteString(value)
}

func attrs(values []attr) string {
	var result strings.Builder
	for _, value := range values {
		result.WriteString(" " + value.key + `="` + EscapeXML(value.value) + `"`)
	}
	return result.String()
}

func (b *xmlBuilder) start(tag string, values ...attr) {
	b.line("<" + tag + attrs(values) + ">")
	b.depth++
}

func (b *xmlBuilder) end(tag string) {
	b.depth--
	b.line("</" + tag + ">")
}

func (b *xmlBuilder) empty(tag string, values ...attr) {
	b.line("<" + tag + attrs(values) + "/>")
}

func (b *xmlBuilder) text(tag, value string) { b.raw(tag, EscapeXML(value)) }

func (b *xmlBuilder) optional(tag, value string) {
	if value != "" {
		b.text(tag, value)
	}
}

func (b *xmlBuilder) raw(tag, content string, values ...attr) {
	b.line("<" + tag + attrs(values) + ">" + content + "</" + tag + ">")
}

func (b *xmlBuilder) rss(feed Feed) {
	ns := []attr{{"version", "2.0"}, {"xmlns:dc", "http://purl.org/dc/elements/1.1/"},
		{"xmlns:content", "http://purl.org/rss/1.0/modules/content/"}, {"xmlns:atom", atomNS}}
	if feed.Itunes != nil {
		ns = append(ns, attr{"xmlns:itunes", itunesNS})
	}
	b.start("rss", ns...)
	b.start("channel")
	b.text("title", feed.Title)
	b.text("link", safeURL(feed.Link))
	b.text("description", feed.Description)
	b.optional("language", feed.Language)
	b.optional("copyright", feed.Copyright)
	if len(feed.Authors) > 0 {
		b.optional("managingEditor", authorEmail(feed.Authors[0]))
	}
	b.optional("lastBuildDate", rfc822(feed.UpdatedAt))
	if feed.FeedURL != "" {
		b.empty("atom:link", attr{"href", safeURL(feed.FeedURL)}, attr{"rel", "self"}, attr{"type", RSS2.ContentType()})
	}
	if feed.ImageURL != "" {
		b.start("image")
		b.text("url", safeURL(feed.ImageURL))
		b.text("title", feed.Title)
		b.text("link", safeURL(feed.Link))
		b.end("image")
	}
	for _, category := range feed.Categories {
		b.text("category", category)
	}
	if feed.Itunes != nil {
		b.channelItunes(*feed.Itunes)
	}
	for _, item := range feed.Items {
		b.rssItem(item, feed.Itunes != nil)
	}
	b.end("channel")
	b.end("rss")
}

func (b *xmlBuilder) rssItem(item Item, podcast bool) {
	b.start("item")
	b.text("title", item.Title)
	b.optional("link", safeURL(item.Link))
	lowerID := strings.ToLower(strings.TrimSpace(item.ID))
	permalink := strings.HasPrefix(lowerID, "https://") || strings.HasPrefix(lowerID, "http://")
	b.raw("guid", EscapeXML(item.ID), attr{"isPermaLink", strconv.FormatBool(permalink)})
	b.optional("pubDate", rfc822(item.PublishedAt))
	if len(item.Authors) > 0 {
		author := item.Authors[0]
		if author.Email != "" {
			b.text("author", authorEmail(author))
		} else {
			b.optional("dc:creator", author.Name)
		}
	}
	for _, category := range item.Categories {
		b.text("category", category)
	}
	if item.Summary != nil {
		b.raw("description", WrapCDATA(*item.Summary))
	}
	if item.Content != nil {
		b.raw("content:encoded", WrapCDATA(*item.Content))
	}
	for _, enclosure := range item.Enclosures {
		length := int64(0)
		if enclosure.Length != nil {
			length = *enclosure.Length
		}
		b.empty("enclosure", attr{"url", safeURL(enclosure.URL)}, attr{"length", strconv.FormatInt(length, 10)}, attr{"type", enclosureType(enclosure)})
	}
	if podcast && item.Itunes != nil {
		b.itemItunes(*item.Itunes)
	}
	b.end("item")
}

func (b *xmlBuilder) channelItunes(value ChannelItunes) {
	b.optional("itunes:author", value.Author)
	if value.Summary != "" {
		b.raw("itunes:summary", WrapCDATA(value.Summary))
	}
	b.podcastArtwork(value.Explicit, value.ImageURL)
	b.optional("itunes:type", value.Type)
	if value.Owner != nil {
		b.start("itunes:owner")
		b.text("itunes:name", value.Owner.Name)
		b.text("itunes:email", value.Owner.Email)
		b.end("itunes:owner")
	}
	for _, category := range value.Categories {
		b.empty("itunes:category", attr{"text", category})
	}
}

func (b *xmlBuilder) itemItunes(value ItemItunes) {
	b.optional("itunes:author", value.Author)
	if value.DurationSeconds != nil {
		b.optional("itunes:duration", FormatDuration(*value.DurationSeconds))
	}
	b.podcastArtwork(value.Explicit, value.ImageURL)
	if value.Episode != nil {
		b.text("itunes:episode", strconv.Itoa(*value.Episode))
	}
	if value.Season != nil {
		b.text("itunes:season", strconv.Itoa(*value.Season))
	}
	if value.Summary != "" {
		b.raw("itunes:summary", WrapCDATA(value.Summary))
	}
}

func (b *xmlBuilder) podcastArtwork(explicit *bool, imageURL string) {
	if explicit != nil {
		b.text("itunes:explicit", strconv.FormatBool(*explicit))
	}
	if imageURL != "" {
		b.empty("itunes:image", attr{"href", safeURL(imageURL)})
	}
}

func FormatDuration(seconds float64) string {
	if math.IsNaN(seconds) || math.IsInf(seconds, 0) || seconds < 0 || seconds >= math.MaxInt64 {
		return ""
	}
	total := int64(seconds)
	return fmt.Sprintf("%02d:%02d:%02d", total/3600, total/60%60, total%60)
}

func authorEmail(author Author) string {
	if author.Email != "" && author.Name != "" {
		return author.Email + " (" + author.Name + ")"
	}
	return author.Email
}

func (b *xmlBuilder) atom(feed Feed, clock func() time.Time) {
	updated := iso(feed.UpdatedAt)
	if updated == "" {
		if clock == nil {
			clock = time.Now
		}
		updated = iso(clock())
	}
	ns := []attr{{"xmlns", atomNS}}
	if feed.Language != "" {
		ns = append(ns, attr{"xml:lang", feed.Language})
	}
	b.start("feed", ns...)
	id := feed.FeedURL
	if id == "" {
		id = feed.Link
	}
	b.text("id", id)
	b.text("title", feed.Title)
	b.optional("subtitle", feed.Description)
	b.text("updated", updated)
	b.empty("link", attr{"rel", "alternate"}, attr{"href", safeURL(feed.Link)})
	if feed.FeedURL != "" {
		b.empty("link", attr{"rel", "self"}, attr{"href", safeURL(feed.FeedURL)}, attr{"type", Atom1.ContentType()})
	}
	if feed.ImageURL != "" {
		b.text("logo", safeURL(feed.ImageURL))
		b.text("icon", safeURL(feed.ImageURL))
	}
	b.optional("rights", feed.Copyright)
	for _, author := range feed.Authors {
		b.atomAuthor(author)
	}
	for _, item := range feed.Items {
		b.atomItem(item, updated)
	}
	b.end("feed")
}

func (b *xmlBuilder) atomAuthor(author Author) {
	name := author.Name
	if name == "" {
		name = "Anonymous"
	}
	b.start("author")
	b.text("name", name)
	b.optional("email", author.Email)
	b.optional("uri", safeURL(author.URL))
	b.end("author")
}

func (b *xmlBuilder) atomItem(item Item, feedUpdated string) {
	b.start("entry")
	b.text("id", item.ID)
	b.text("title", item.Title)
	if item.Link != "" {
		b.empty("link", attr{"rel", "alternate"}, attr{"href", safeURL(item.Link)})
	}
	published, updated := iso(item.PublishedAt), iso(item.UpdatedAt)
	if updated == "" {
		updated = published
	}
	if updated == "" {
		updated = feedUpdated
	}
	b.text("updated", updated)
	b.optional("published", published)
	for _, author := range item.Authors {
		b.atomAuthor(author)
	}
	for _, category := range item.Categories {
		b.empty("category", attr{"term", category})
	}
	if item.Summary != nil {
		b.raw("summary", WrapCDATA(*item.Summary), attr{"type", "html"})
	}
	if item.Content != nil {
		if asHTML(item) {
			b.raw("content", WrapCDATA(*item.Content), attr{"type", "html"})
		} else {
			b.raw("content", EscapeXML(*item.Content), attr{"type", "text"})
		}
	}
	for _, enclosure := range item.Enclosures {
		values := []attr{{"rel", "enclosure"}, {"href", safeURL(enclosure.URL)}, {"type", enclosureType(enclosure)}}
		if enclosure.Length != nil {
			values = append(values, attr{"length", strconv.FormatInt(*enclosure.Length, 10)})
		}
		if enclosure.Title != "" {
			values = append(values, attr{"title", enclosure.Title})
		}
		b.empty("link", values...)
	}
	b.end("entry")
}
