package feed

import (
	"context"
	"errors"
	"math"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
	"time"
)

func podcastFixture() (Podcast, PodcastOptions) {
	summary, content, duration, episode, season, explicit := "Go & audio", "<p>Go example</p>", 100.9, 2, 1, false
	value := Podcast{
		Title: "Go example podcast & news", Link: "https://example.test/go", Description: "Go podcast ]]> summary.",
		Copyright: "Go Author", Author: "Go Author", ImageURL: "https://example.test/go.png", FeedURL: "https://example.test/go.rss",
		Categories: []PodcastCategory{{Text: "Technology", SubText: "Tech News"}}, Owner: &Owner{Name: "Go Owner", Email: "go@example.test"}, Type: Serial,
		Episodes: []Episode{{GUID: "go-one", Title: "Go <sample>", Description: &summary, ContentEncoded: &content,
			PublishedAt: time.Date(2026, 12, 5, 7, 15, 0, 0, time.UTC), DurationSeconds: &duration, EpisodeNumber: &episode, SeasonNumber: &season,
			Type: Trailer, Explicit: &explicit, Enclosure: PodcastEnclosure{URL: "https://example.test/go.mp3", Length: 42, Type: "audio/mpeg"},
			Transcripts: []Transcript{{URL: "https://example.test/go.vtt", Type: "text/vtt", Language: "en", Rel: "captions"}}}},
	}
	return value, PodcastOptions{BuildDate: time.Date(2026, 12, 7, 12, 0, 0, 0, time.UTC)}
}

func TestTypeScriptPodcastWire(t *testing.T) {
	value, options := podcastFixture()
	want, err := os.ReadFile("testdata/typescript-podcast.xml")
	if err != nil {
		t.Fatal(err)
	}
	got, err := SerializePodcast(value, options)
	if err != nil || string(got) != string(want) {
		t.Fatalf("podcast feed differs from TypeScript: %v\n%s\nwant:\n%s", err, got, want)
	}
	parsed, err := Parse(got, ParseOptions{})
	if err != nil || len(parsed.Items) != 1 || parsed.Items[0].ID != "go-one" || *parsed.Items[0].Enclosures[0].DurationSeconds != 100 {
		t.Fatal("generated podcast fields could not round-trip through the RSS reader")
	}
	options.OmitPodcastNamespace = true
	got, err = SerializePodcast(value, options)
	if err != nil || strings.Contains(string(got), "xmlns:podcast") || strings.Contains(string(got), "podcast:transcript") {
		t.Fatal("iTunes-only mode still emitted Podcast Index elements")
	}
	value.Episodes = append(value.Episodes, value.Episodes[0])
	if _, err := SerializePodcast(value, options); !errors.Is(err, ErrInput) {
		t.Fatal("duplicate lifetime identifiers accepted")
	}
	value.Episodes = value.Episodes[:1]
	invalid := math.Inf(1)
	value.Episodes[0].DurationSeconds = &invalid
	if _, err := SerializePodcast(value, options); !errors.Is(err, ErrInput) {
		t.Fatal("invalid podcast duration accepted")
	}
}

func TestPodcastHTTP(t *testing.T) {
	value, options := podcastFixture()
	var failures int
	handler, err := NewPodcastHandler(PodcastHandlerOptions{Serialize: options, OnError: func(error) { failures++ },
		Load: func(_ context.Context, id string) (*Podcast, error) {
			switch id {
			case "go-podcast":
				return &value, nil
			case "go-unavailable":
				return nil, errors.New("cannot access upstream")
			default:
				return nil, nil
			}
		}})
	if err != nil {
		t.Fatal(err)
	}
	mux := http.NewServeMux()
	mux.Handle("/podcasts/{id}/feed.xml", handler)
	for _, tc := range []struct {
		method, id, header, body string
		status                   int
	}{
		{"GET", "go-podcast", "application/rss+xml; charset=utf-8", "Go example podcast", 200},
		{"HEAD", "go-podcast", "application/rss+xml; charset=utf-8", "", 200},
		{"GET", "go-missing", "text/plain; charset=utf-8", "Podcast not found", 404},
		{"GET", "go-unavailable", "", "", 503},
		{"POST", "go-podcast", "", "", 405},
	} {
		w := httptest.NewRecorder()
		mux.ServeHTTP(w, httptest.NewRequest(tc.method, "/podcasts/"+tc.id+"/feed.xml", nil))
		if w.Code != tc.status || w.Header().Get("Content-Type") != tc.header || tc.body == "" && w.Body.Len() != 0 || !strings.Contains(w.Body.String(), tc.body) {
			t.Errorf("unexpected %s response for %s: %d %q", tc.method, tc.id, w.Code, w.Body)
		}
	}
	if failures != 1 {
		t.Fatal("loader failure was not reported to the calling app")
	}
}
