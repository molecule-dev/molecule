// Package feed serves RSS 2.0, Atom 1.0, and JSON Feed 1.1 from a common feed model.
package feed

import (
	"errors"
	"fmt"
	"net/url"
	"strings"
	"time"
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
	if format.ContentType() == "" || value.Title == "" || value.Link == "" || format == RSS2 && value.Description == "" {
		return nil, ErrInput
	}
	for i, item := range value.Items {
		if item.ID == "" {
			return nil, fmt.Errorf("%w: items[%d].id is required", ErrInput, i)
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
		return nil, fmt.Errorf("%w: invalid UTF-8 XML declaration", ErrInput)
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
	clean := strings.TrimSpace(cleanXML(raw))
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

func iso(when time.Time) string {
	if when.IsZero() {
		return ""
	}
	return when.UTC().Format("2006-01-02T15:04:05.000Z")
}

func rfc822(when time.Time) string {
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
