package feed

import (
	"bytes"
	"crypto/sha1"
	"encoding/hex"
	"encoding/json"
	"encoding/xml"
	"errors"
	"fmt"
	"io"
	"math"
	"strconv"
	"strings"
	"time"
)

const (
	RDF1        Format = "rdf-1.0"
	maxFeedSize        = 8 << 20
	maxXMLDepth        = 128
)

var ErrParse = errors.New("feed: malformed or unsupported document")

// ParseError reports the format when a response body cannot be parsed.
type ParseError struct {
	Format  Format
	Message string
}

func (e *ParseError) Error() string { return e.Message }
func (e *ParseError) Unwrap() error { return ErrParse }

type ParseOptions struct {
	ContentType        string
	Format             Format
	PreserveUnsafeHTML bool
}

type ParsedFeed struct {
	Feed  Metadata     `json:"feed"`
	Items []ParsedItem `json:"items"`
}

type Metadata struct {
	Title       string `json:"title"`
	Description string `json:"description,omitempty"`
	Link        string `json:"link,omitempty"`
	FeedURL     string `json:"feedUrl,omitempty"`
	Language    string `json:"language,omitempty"`
	UpdatedAt   string `json:"updatedAt,omitempty"`
	Author      string `json:"author,omitempty"`
	Copyright   string `json:"copyright,omitempty"`
	ImageURL    string `json:"imageUrl,omitempty"`
	Format      Format `json:"format"`
}

type ParsedItem struct {
	ID          string            `json:"id"`
	Title       string            `json:"title"`
	Link        string            `json:"link,omitempty"`
	Summary     string            `json:"summary,omitempty"`
	Content     string            `json:"content,omitempty"`
	Author      string            `json:"author,omitempty"`
	PublishedAt string            `json:"publishedAt,omitempty"`
	UpdatedAt   string            `json:"updatedAt,omitempty"`
	Categories  []string          `json:"categories,omitempty"`
	Enclosures  []ParsedEnclosure `json:"enclosures,omitempty"`
}

type ParsedEnclosure struct {
	URL             string   `json:"url"`
	Type            string   `json:"type,omitempty"`
	Length          *float64 `json:"length,omitempty"`
	Title           string   `json:"title,omitempty"`
	DurationSeconds *float64 `json:"durationSeconds,omitempty"`
}

// DetectFormat inspects the document's first XML element or JSON hint.
func DetectFormat(body []byte, contentType string) Format {
	body = trimFeed(body)
	if len(body) == 0 || len(body) > maxFeedSize {
		return ""
	}
	if strings.Contains(strings.ToLower(contentType), "json") || body[0] == '{' || body[0] == '[' {
		return JSONFeed
	}
	decoder := xml.NewDecoder(bytes.NewReader(body))
	for {
		token, err := decoder.Token()
		if err != nil {
			return ""
		}
		switch token := token.(type) {
		case xml.StartElement:
			return rootFormat(token.Name.Local)
		case xml.Directive:
			return ""
		}
	}
}

// Parse reads an RSS, Atom, RDF, or JSON feed without issuing network requests.
// HTML content is sanitized unless explicitly preserved by the caller.
func Parse(body []byte, options ParseOptions) (ParsedFeed, error) {
	body = trimFeed(body)
	if len(body) == 0 {
		return ParsedFeed{}, &ParseError{Message: "Feed body is empty"}
	}
	if len(body) > maxFeedSize {
		return ParsedFeed{}, &ParseError{Format: options.Format, Message: "Feed body exceeds the supported size"}
	}
	format := options.Format
	if format == "" {
		format = DetectFormat(body, options.ContentType)
	}
	if format == JSONFeed {
		return parseJSON(body, options.PreserveUnsafeHTML)
	}
	if format != RSS2 && format != Atom1 && format != RDF1 {
		message := "Unsupported feed format"
		if format == "" {
			message = "Unable to detect feed format — pass options.format to override"
		}
		return ParsedFeed{}, &ParseError{Format: format, Message: message}
	}
	root, err := readXML(body)
	if err != nil || rootFormat(root.name.Local) != format {
		return ParsedFeed{}, &ParseError{Format: format, Message: fmt.Sprintf("Invalid %s document", format)}
	}
	if format == Atom1 {
		return readAtom(root, body, options.PreserveUnsafeHTML), nil
	}
	return readRSS(root, body, format, options.PreserveUnsafeHTML), nil
}

func trimFeed(body []byte) []byte {
	return bytes.TrimSpace(bytes.TrimPrefix(bytes.TrimSpace(body), []byte{0xef, 0xbb, 0xbf}))
}

func rootFormat(local string) Format {
	switch strings.ToLower(local) {
	case "rss":
		return RSS2
	case "feed":
		return Atom1
	case "rdf":
		return RDF1
	default:
		return ""
	}
}

func choose(values ...string) string {
	for _, value := range values {
		if value != "" {
			return value
		}
	}
	return ""
}

func itemID(title, date string) string {
	sum := sha1.Sum([]byte(title + "\x01" + date))
	return hex.EncodeToString(sum[:])
}

func normalizeDate(value string) string {
	if value == "" {
		return ""
	}
	for _, layout := range []string{time.RFC3339Nano, time.RFC1123Z, time.RFC1123, time.RFC822Z, time.RFC822,
		"Mon, 2 Jan 2006 15:04:05 -0700", "Mon, 2 Jan 2006 15:04:05 MST", time.RFC850, time.DateOnly} {
		if when, err := time.Parse(layout, value); err == nil {
			return FormatISO(when)
		}
	}
	return ""
}

func nonnegative(value string) *float64 {
	if value == "" {
		return nil
	}
	if n, err := strconv.ParseFloat(value, 64); err == nil && n >= 0 && !math.IsInf(n, 0) {
		return &n
	}
	return nil
}

func podcastDuration(value string) *float64 {
	parts := strings.Split(value, ":")
	if len(parts) > 3 {
		return nil
	}
	var total float64
	for _, part := range parts {
		value := nonnegative(strings.TrimSpace(part))
		if value == nil {
			return nil
		}
		total = total*60 + *value
	}
	if math.IsInf(total, 0) {
		return nil
	}
	return &total
}

func contentHTML(value string, raw bool) string {
	if raw {
		return value
	}
	return SanitizeHTML(value)
}

func parseJSON(body []byte, preserve bool) (ParsedFeed, error) {
	decoder := json.NewDecoder(bytes.NewReader(body))
	var document map[string]any
	if err := decoder.Decode(&document); err != nil || document == nil {
		return ParsedFeed{}, &ParseError{Format: JSONFeed, Message: "Invalid JSON Feed object"}
	}
	if err := decoder.Decode(new(any)); !errors.Is(err, io.EOF) {
		return ParsedFeed{}, &ParseError{Format: JSONFeed, Message: "Unexpected data after JSON Feed"}
	}
	title, _ := document["title"].(string)
	out := ParsedFeed{Feed: Metadata{Title: title, Description: field(document, "description"),
		Link: safeURL(field(document, "home_page_url")), FeedURL: safeURL(field(document, "feed_url")),
		Language: field(document, "language"), Author: jsonAuthorName(document),
		ImageURL: safeURL(choose(field(document, "icon"), field(document, "favicon"))), Format: JSONFeed}, Items: []ParsedItem{}}
	items, _ := document["items"].([]any)
	for _, raw := range items {
		if item, ok := raw.(map[string]any); ok {
			out.Items = append(out.Items, readJSONItem(item, preserve))
		}
	}
	return out, nil
}

func readJSONItem(item map[string]any, preserve bool) ParsedItem {
	out := ParsedItem{Title: field(item, "title"), Link: safeURL(choose(field(item, "url"), field(item, "external_url"))),
		Summary: contentHTML(field(item, "summary"), preserve),
		Content: contentHTML(choose(field(item, "content_html"), field(item, "content_text")), preserve), Author: jsonAuthorName(item),
		PublishedAt: normalizeDate(field(item, "date_published")), UpdatedAt: normalizeDate(field(item, "date_modified"))}
	out.ID = choose(field(item, "id"), out.Link, itemID(out.Title, out.PublishedAt))
	tags, _ := item["tags"].([]any)
	for _, raw := range tags {
		if name, ok := raw.(string); ok && name != "" {
			out.Categories = append(out.Categories, name)
		}
	}
	attachments, _ := item["attachments"].([]any)
	for _, raw := range attachments {
		if attachment, ok := raw.(map[string]any); ok && field(attachment, "url") != "" {
			out.Enclosures = append(out.Enclosures, ParsedEnclosure{URL: safeURL(field(attachment, "url")), Type: field(attachment, "mime_type"),
				Title: field(attachment, "title"), Length: numericField(attachment, "size_in_bytes"), DurationSeconds: numericField(attachment, "duration_in_seconds")})
		}
	}
	return out
}

func field(value map[string]any, name string) string {
	text, _ := value[name].(string)
	return strings.TrimSpace(text)
}

func numericField(value map[string]any, name string) *float64 {
	if n, ok := value[name].(float64); ok && n >= 0 {
		return &n
	}
	return nil
}

func jsonAuthorName(document map[string]any) string {
	value := document["author"]
	if value == nil {
		value = document["authors"]
	}
	for {
		switch author := value.(type) {
		case []any:
			if len(author) == 0 {
				return ""
			}
			value = author[0]
		case map[string]any:
			return choose(field(author, "name"), field(author, "url"))
		case string:
			return strings.TrimSpace(author)
		default:
			return ""
		}
	}
}
