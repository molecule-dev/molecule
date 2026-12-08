package feed

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"strconv"
	"time"
)

const podcastNS = "https://podcastindex.org/namespace/1.0"

type PodcastType string

const (
	Episodic PodcastType = "episodic"
	Serial   PodcastType = "serial"
)

type EpisodeType string

const (
	Full    EpisodeType = "full"
	Trailer EpisodeType = "trailer"
	Bonus   EpisodeType = "bonus"
)

type PodcastCategory struct{ Text, SubText string }
type Transcript struct{ URL, Type, Language, Rel string }

type PodcastEnclosure struct {
	URL, Type string
	Length    int64
}

type Episode struct {
	GUID, Title, Link, Author, ImageURL string
	Description, ContentEncoded         *string
	PublishedAt                         time.Time
	DurationSeconds                     *float64
	EpisodeNumber, SeasonNumber         *int
	Type                                EpisodeType
	Explicit                            *bool
	Enclosure                           PodcastEnclosure
	Transcripts                         []Transcript
}

type Podcast struct {
	Title, Link, Description    string
	Language, Copyright, Author string
	ImageURL, FeedURL           string
	Categories                  []PodcastCategory
	Explicit                    bool
	Type                        PodcastType
	Owner                       *Owner
	LastBuildDate               time.Time
	Episodes                    []Episode
}

type PodcastOptions struct {
	OmitPodcastNamespace bool
	BuildDate            time.Time
	Clock                func() time.Time
}

func SerializePodcast(value Podcast, options PodcastOptions) ([]byte, error) {
	if value.Title == "" || !publicMediaURL(value.Link) || value.Description == "" || (value.Type != "" && value.Type != Episodic && value.Type != Serial) {
		return nil, fmt.Errorf("%w: invalid podcast metadata", ErrInput)
	}
	seen := make(map[string]bool)
	for i, episode := range value.Episodes {
		if episode.GUID == "" || seen[episode.GUID] || episode.Title == "" || !publicMediaURL(episode.Enclosure.URL) || episode.Enclosure.Type == "" ||
			(episode.Type != "" && episode.Type != Full && episode.Type != Trailer && episode.Type != Bonus) {
			return nil, fmt.Errorf("%w: invalid or duplicate podcast episode at index %d", ErrInput, i)
		}
		if episode.DurationSeconds != nil && FormatDuration(*episode.DurationSeconds) == "" {
			return nil, fmt.Errorf("%w: invalid duration at episode index %d", ErrInput, i)
		}
		seen[episode.GUID] = true
		if !options.OmitPodcastNamespace {
			for _, transcript := range episode.Transcripts {
				if !publicMediaURL(transcript.URL) || transcript.Type == "" || (transcript.Rel != "" && transcript.Rel != "captions") {
					return nil, fmt.Errorf("%w: invalid transcript at episode index %d", ErrInput, i)
				}
			}
		}
	}
	buildDate := options.BuildDate
	if buildDate.IsZero() {
		buildDate = value.LastBuildDate
	}
	if buildDate.IsZero() {
		if options.Clock == nil {
			options.Clock = time.Now
		}
		buildDate = options.Clock()
	}
	b := xmlBuilder{pretty: true, flat: true}
	b.line(`<?xml version="1.0" encoding="UTF-8"?>`)
	ns := []attr{{"version", "2.0"}, {"xmlns:itunes", itunesNS}, {"xmlns:atom", atomNS}, {"xmlns:content", "http://purl.org/rss/1.0/modules/content/"}}
	if !options.OmitPodcastNamespace {
		ns = append(ns, attr{"xmlns:podcast", podcastNS})
	}
	b.start("rss", ns...)
	b.start("channel")
	b.text("title", value.Title)
	b.text("link", safeURL(value.Link))
	b.raw("description", WrapCDATA(value.Description))
	b.text("language", choose(value.Language, "en"))
	b.text("lastBuildDate", FormatRFC822(buildDate))
	b.text("generator", "@molecule/api-feed-podcast")
	b.optional("copyright", value.Copyright)
	if value.FeedURL != "" {
		b.empty("atom:link", attr{"href", safeURL(value.FeedURL)}, attr{"rel", "self"}, attr{"type", RSS2.ContentType()})
	}
	b.optional("itunes:author", value.Author)
	b.raw("itunes:summary", WrapCDATA(value.Description))
	if value.ImageURL != "" {
		b.empty("itunes:image", attr{"href", safeURL(value.ImageURL)})
		b.start("image")
		b.text("url", safeURL(value.ImageURL))
		b.text("title", value.Title)
		b.text("link", safeURL(value.Link))
		b.end("image")
	}
	for _, category := range value.Categories {
		attribute := attr{"text", category.Text}
		if category.SubText == "" {
			b.empty("itunes:category", attribute)
		} else {
			b.start("itunes:category", attribute)
			b.empty("itunes:category", attr{"text", category.SubText})
			b.end("itunes:category")
		}
	}
	b.text("itunes:explicit", strconv.FormatBool(value.Explicit))
	b.optional("itunes:type", string(value.Type))
	if value.Owner != nil {
		b.start("itunes:owner")
		b.text("itunes:name", value.Owner.Name)
		b.text("itunes:email", value.Owner.Email)
		b.end("itunes:owner")
	}
	for _, episode := range value.Episodes {
		b.episode(episode, !options.OmitPodcastNamespace)
	}
	b.end("channel")
	b.end("rss")
	return []byte(b.String()), nil
}

func (b *xmlBuilder) episode(episode Episode, includePodcastNamespace bool) {
	b.start("item")
	b.text("title", episode.Title)
	b.raw("guid", EscapeXML(episode.GUID), attr{"isPermaLink", "false"})
	b.optional("link", safeURL(episode.Link))
	b.optional("pubDate", FormatRFC822(episode.PublishedAt))
	b.optional("itunes:author", episode.Author)
	if episode.Description != nil {
		b.raw("description", WrapCDATA(*episode.Description))
		b.raw("itunes:summary", WrapCDATA(*episode.Description))
	}
	if episode.ContentEncoded != nil {
		b.raw("content:encoded", WrapCDATA(*episode.ContentEncoded))
	}
	if episode.ImageURL != "" {
		b.empty("itunes:image", attr{"href", safeURL(episode.ImageURL)})
	}
	if episode.DurationSeconds != nil {
		duration, _ := FormatPodcastDuration(*episode.DurationSeconds)
		b.text("itunes:duration", duration)
	}
	if episode.EpisodeNumber != nil {
		b.text("itunes:episode", strconv.Itoa(*episode.EpisodeNumber))
	}
	if episode.SeasonNumber != nil {
		b.text("itunes:season", strconv.Itoa(*episode.SeasonNumber))
	}
	b.text("itunes:episodeType", choose(string(episode.Type), string(Full)))
	if episode.Explicit != nil {
		b.text("itunes:explicit", strconv.FormatBool(*episode.Explicit))
	}
	b.empty("enclosure", attr{"url", safeURL(episode.Enclosure.URL)},
		attr{"length", strconv.FormatInt(max(0, episode.Enclosure.Length), 10)}, attr{"type", episode.Enclosure.Type})
	if includePodcastNamespace {
		for _, transcript := range episode.Transcripts {
			attributes := []attr{{"url", safeURL(transcript.URL)}, {"type", transcript.Type}}
			if transcript.Language != "" {
				attributes = append(attributes, attr{"language", transcript.Language})
			}
			if transcript.Rel != "" {
				attributes = append(attributes, attr{"rel", transcript.Rel})
			}
			b.empty("podcast:transcript", attributes...)
		}
	}
	b.end("item")
}

// FormatPodcastDuration emits MM:SS or HH:MM:SS according to the episode length.
func FormatPodcastDuration(seconds float64) (string, error) {
	value := FormatDuration(seconds)
	if value == "" {
		return "", fmt.Errorf("%w: podcast duration must be a non-negative finite number", ErrInput)
	}
	if seconds < 3600 {
		return value[3:], nil
	}
	return value, nil
}

func publicMediaURL(raw string) bool {
	url := safeURL(raw)
	return len(url) > 0 && url != "about:blank"
}

type PodcastLoader func(context.Context, string) (*Podcast, error)

type PodcastHandlerOptions struct {
	Load      PodcastLoader
	ResolveID func(*http.Request) string
	Serialize PodcastOptions
	OnError   func(error)
}

func NewPodcastHandler(options PodcastHandlerOptions) (http.Handler, error) {
	if options.Load == nil {
		return nil, errors.New("feed: a podcast loader is required")
	}
	if options.ResolveID == nil {
		options.ResolveID = func(r *http.Request) string { return r.PathValue("id") }
	}
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet && r.Method != http.MethodHead {
			w.Header().Set("Allow", "GET, HEAD")
			w.WriteHeader(http.StatusMethodNotAllowed)
			return
		}
		id := options.ResolveID(r)
		var value *Podcast
		var err error
		if id != "" {
			value, err = loadSafely(func() (*Podcast, error) { return options.Load(r.Context(), id) })
		}
		if err != nil {
			podcastError(w, options, err)
			return
		}
		if value == nil {
			w.Header().Set("Content-Type", "text/plain; charset=utf-8")
			w.WriteHeader(http.StatusNotFound)
			if r.Method != http.MethodHead {
				_, _ = w.Write([]byte("Podcast not found"))
			}
			return
		}
		body, err := SerializePodcast(*value, options.Serialize)
		if err != nil {
			podcastError(w, options, err)
			return
		}
		w.Header().Set("Content-Type", "application/rss+xml; charset=utf-8")
		w.Header().Set("X-Content-Type-Options", "nosniff")
		w.Header().Set("Content-Length", strconv.Itoa(len(body)))
		if r.Method != http.MethodHead {
			_, _ = w.Write(body)
		}
	}), nil
}

func podcastError(w http.ResponseWriter, options PodcastHandlerOptions, err error) {
	reportError(options.OnError, err)
	w.WriteHeader(http.StatusServiceUnavailable)
}
