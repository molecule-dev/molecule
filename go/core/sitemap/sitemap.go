// Package sitemap defines sitemap, RSS and Atom generators.
package sitemap

import "time"

type Frequency string

const (
	Always  Frequency = "always"
	Hourly  Frequency = "hourly"
	Daily   Frequency = "daily"
	Weekly  Frequency = "weekly"
	Monthly Frequency = "monthly"
	Yearly  Frequency = "yearly"
	Never   Frequency = "never"
)

const Category = "sitemap"

// Date retains a caller-supplied W3C string or formats a Go timestamp via DateAt.
type Date string

func DateAt(value time.Time) Date { return Date(value.UTC().Format("2006-01-02T15:04:05.000Z")) }

type Alternate struct{ Href, Language string }
type Image struct{ Location, Caption, Title string }

type URL struct {
	Location     string
	LastModified Date
	Frequency    Frequency
	Priority     *float64
	Alternates   []Alternate
	Images       []Image
}

type RSSFeed struct {
	Title, Description, Link, Language string
	Items                              []RSSItem
}

type RSSItem struct {
	Title, Description, Link, Author string
	GUID                             *string
	Published                        Date
	Categories                       []string
}

type AtomFeed struct {
	Title, Subtitle, Link, ID string
	Updated                   Date
	Author                    *AtomAuthor
	Entries                   []AtomEntry
}

type AtomAuthor struct{ Name, Email, URI string }

type AtomEntry struct {
	Title, Link, Summary, Content string
	ID                            *string
	Updated                       Date
	Author                        *AtomAuthor
	Categories                    []string
}

type Provider interface {
	AddURL(URL) error
	Generate() ([]byte, error)
	GenerateIndex([]string) ([]byte, error)
	RSS(RSSFeed) ([]byte, error)
	Atom(AtomFeed) ([]byte, error)
}
