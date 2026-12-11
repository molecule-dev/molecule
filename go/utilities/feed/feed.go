// Package feed serves RSS 2.0, Atom 1.0, and JSON Feed 1.1 from a common feed model.
package feed

import (
	"errors"
	"fmt"
	"net/url"
	"strings"
	"time"

	"github.com/molecule-dev/molecule/go/internal/xmlwire"
)

type Format string

const (
	RSS2     Format = "rss-2.0"
	Atom1    Format = "atom-1.0"
	JSONFeed Format = "json-feed"
)

func (format Format) ContentType() string {
	switch format {
	case RSS2:
		return "application/rss+xml"
	case Atom1:
		return "application/atom+xml"
	case JSONFeed:
		return "application/feed+json"
	default:
		return ""
	}
}

var ErrInput = errors.New("feed: invalid format or document")

// SerializeError reports the output format and the invalid feed requirement.
type SerializeError struct {
	Format  Format
	Message string
}

func (e *SerializeError) Error() string { return e.Message }
func (e *SerializeError) Unwrap() error { return ErrInput }

type Author struct{ Name, Email, URL, AvatarURL string }

type Enclosure struct {
	URL, Type, Title string
	Length           *int64
	DurationSeconds  *float64
}

type ItemItunes struct {
	DurationSeconds           *float64
	ImageURL, Author, Summary string
	Explicit                  *bool
	Episode, Season           *int
}

type Owner struct{ Name, Email string }

type ChannelItunes struct {
	Author, ImageURL, Summary string
	Type                      string
	Owner                     *Owner
	Explicit                  *bool
	Categories                []string
}

type Item struct {
	ID, Title, Link        string
	Summary, Content       *string
	ContentIsHTML          *bool
	Authors                []Author
	PublishedAt, UpdatedAt time.Time
	Categories             []string
	Enclosures             []Enclosure
	Itunes                 *ItemItunes
}

type Feed struct {
	Title, Link, Description string
	FeedURL, Language        string
	Copyright, ImageURL      string
	UpdatedAt                time.Time
	Authors                  []Author
	Categories               []string
	Itunes                   *ChannelItunes
	Items                    []Item
}

type Options struct {
	Pretty      *bool
	Declaration *string
	Clock       func() time.Time
}

func Serialize(value Feed, format Format, options Options) ([]byte, error) {
	problem := ""
	switch {
	case format.ContentType() == "":
		problem = "unsupported feed output format"
	case value.Title == "":
		problem = "feed.title is required"
	case value.Link == "":
		problem = "feed.link is required"
	case format == RSS2 && value.Description == "":
		problem = "feed.description is required for RSS 2.0"
	}
	if problem != "" {
		return nil, &SerializeError{Format: format, Message: problem}
	}
	for i, item := range value.Items {
		if item.ID == "" {
			return nil, &SerializeError{Format: format, Message: fmt.Sprintf("feed.items[%d].id is required", i)}
		}
	}
	pretty := format != JSONFeed
	if options.Pretty != nil {
		pretty = *options.Pretty
	}
	if format == JSONFeed {
		return serializeJSON(value, pretty)
	}
	declaration := `<?xml version="1.0" encoding="UTF-8"?>`
	if options.Declaration != nil {
		declaration = *options.Declaration
	}
	if !validDeclaration(declaration) {
		return nil, &SerializeError{Format: format, Message: "invalid UTF-8 XML declaration"}
	}
	builder := xmlBuilder{pretty: pretty}
	if declaration != "" {
		builder.line(declaration)
	}
	if format == RSS2 {
		builder.rss(value)
	} else {
		builder.atom(value, options.Clock)
	}
	return []byte(builder.String()), nil
}

// SerializeRSS2 produces RSS 2.0 with an optional XML layout.
func SerializeRSS2(value Feed, options Options) ([]byte, error) {
	return Serialize(value, RSS2, options)
}

// SerializeAtom1 produces Atom 1.0 with an optional XML layout.
func SerializeAtom1(value Feed, options Options) ([]byte, error) {
	return Serialize(value, Atom1, options)
}

// SerializeJSONFeed produces JSON Feed 1.1.
func SerializeJSONFeed(value Feed, options Options) ([]byte, error) {
	return Serialize(value, JSONFeed, options)
}

// EscapeURL normalizes allowed feed links and XML-escapes their text.
func EscapeURL(value string) string { return EscapeXML(safeURL(value)) }

// EscapeAttribute encodes the same characters as XML text, including both quotes.
func EscapeAttribute(value string) string { return EscapeXML(value) }

// LooksLikeHTTPURL reports whether an identifier uses an HTTP or HTTPS prefix.
func LooksLikeHTTPURL(value string) bool {
	value = strings.ToLower(strings.TrimSpace(value))
	return strings.HasPrefix(value, "http://") || strings.HasPrefix(value, "https://")
}

// Indent adds the requested spaces to nonempty lines.
func Indent(body string, width int) string {
	if body == "" || width <= 0 {
		return body
	}
	lines := strings.Split(body, "\n")
	prefix := strings.Repeat(" ", width)
	for index, line := range lines {
		if line != "" {
			lines[index] = prefix + line
		}
	}
	return strings.Join(lines, "\n")
}

func validDeclaration(declaration string) bool {
	if declaration == "" {
		return true
	}
	// Keep the declaration limited to a standalone XML instruction in UTF-8.
	declaration = strings.ReplaceAll(strings.ToLower(declaration), "'", `"`)
	switch declaration {
	case `<?xml version="1.0"?>`, `<?xml version="1.0" encoding="utf-8"?>`,
		`<?xml version="1.0" standalone="yes"?>`, `<?xml version="1.0" standalone="no"?>`,
		`<?xml version="1.0" encoding="utf-8" standalone="yes"?>`, `<?xml version="1.0" encoding="utf-8" standalone="no"?>`:
		return true
	default:
		return false
	}
}

func asHTML(item Item) bool { return item.ContentIsHTML == nil || *item.ContentIsHTML }

func safeURL(raw string) string {
	clean := strings.TrimSpace(xmlwire.Clean(raw))
	parsed, err := url.Parse(clean)
	if err != nil {
		return "about:blank"
	}
	switch strings.ToLower(parsed.Scheme) {
	case "", "http", "https", "mailto", "ftp", "tel":
		return clean
	default:
		return "about:blank"
	}
}

// FormatISO renders the timestamp in UTC with millisecond precision.
func FormatISO(when time.Time) string {
	if when.IsZero() {
		return ""
	}
	return when.UTC().Format("2006-01-02T15:04:05.000Z")
}

// FormatRFC822 renders the timestamp in GMT for RSS publication dates.
func FormatRFC822(when time.Time) string {
	if when.IsZero() {
		return ""
	}
	return when.UTC().Format("Mon, 02 Jan 2006 15:04:05 GMT")
}

func enclosureType(value Enclosure) string {
	if value.Type == "" {
		return "application/octet-stream"
	}
	return value.Type
}
