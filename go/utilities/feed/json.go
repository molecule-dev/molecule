package feed

import (
	"bytes"
	"encoding/json"
	"math"
)

type jsonDocument struct {
	Version     string       `json:"version"`
	Title       string       `json:"title"`
	HomePage    string       `json:"home_page_url"`
	FeedURL     string       `json:"feed_url,omitempty"`
	Description string       `json:"description,omitempty"`
	Language    string       `json:"language,omitempty"`
	Icon        string       `json:"icon,omitempty"`
	Favicon     string       `json:"favicon,omitempty"`
	Authors     []jsonAuthor `json:"authors,omitempty"`
	Items       []jsonItem   `json:"items"`
}

type jsonAuthor struct {
	Name   string `json:"name,omitempty"`
	URL    string `json:"url,omitempty"`
	Avatar string `json:"avatar,omitempty"`
}

type jsonItem struct {
	ID          string           `json:"id"`
	Title       string           `json:"title"`
	URL         string           `json:"url,omitempty"`
	External    string           `json:"external_url,omitempty"`
	Summary     *string          `json:"summary,omitempty"`
	ContentHTML *string          `json:"content_html,omitempty"`
	ContentText *string          `json:"content_text,omitempty"`
	Published   string           `json:"date_published,omitempty"`
	Modified    string           `json:"date_modified,omitempty"`
	Authors     []jsonAuthor     `json:"authors,omitempty"`
	Tags        []string         `json:"tags,omitempty"`
	Attachments []jsonAttachment `json:"attachments,omitempty"`
}

type jsonAttachment struct {
	URL      string   `json:"url"`
	MIMEType string   `json:"mime_type"`
	Length   *int64   `json:"size_in_bytes,omitempty"`
	Duration *float64 `json:"duration_in_seconds,omitempty"`
	Title    string   `json:"title,omitempty"`
}

func serializeJSON(feed Feed, pretty bool) ([]byte, error) {
	icon := safeURL(feed.ImageURL)
	document := jsonDocument{
		Version: "https://jsonfeed.org/version/1.1", Title: feed.Title, HomePage: safeURL(feed.Link),
		FeedURL: safeURL(feed.FeedURL), Description: feed.Description, Language: feed.Language, Icon: icon, Favicon: icon,
		Authors: jsonAuthors(feed.Authors), Items: make([]jsonItem, 0, len(feed.Items)),
	}
	for _, item := range feed.Items {
		link := safeURL(item.Link)
		out := jsonItem{ID: item.ID, Title: item.Title, URL: link, External: link, Summary: item.Summary,
			Published: FormatISO(item.PublishedAt), Modified: FormatISO(item.UpdatedAt), Authors: jsonAuthors(item.Authors), Tags: item.Categories}
		if asHTML(item) {
			out.ContentHTML = item.Content
		} else {
			out.ContentText = item.Content
		}
		for _, enclosure := range item.Enclosures {
			duration := enclosure.DurationSeconds
			if duration != nil && (math.IsNaN(*duration) || math.IsInf(*duration, 0)) {
				duration = nil
			}
			out.Attachments = append(out.Attachments, jsonAttachment{
				URL: safeURL(enclosure.URL), MIMEType: enclosureType(enclosure), Length: enclosure.Length, Duration: duration, Title: enclosure.Title,
			})
		}
		document.Items = append(document.Items, out)
	}
	var body bytes.Buffer
	encoder := json.NewEncoder(&body)
	encoder.SetEscapeHTML(false)
	if pretty {
		encoder.SetIndent("", "  ")
	}
	if err := encoder.Encode(document); err != nil {
		return nil, err
	}
	return bytes.TrimSuffix(body.Bytes(), []byte{'\n'}), nil
}

func jsonAuthors(authors []Author) []jsonAuthor {
	var result []jsonAuthor
	for _, author := range authors {
		result = append(result, jsonAuthor{author.Name, safeURL(author.URL), safeURL(author.AvatarURL)})
	}
	return result
}
