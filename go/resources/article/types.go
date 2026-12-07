// Package article implements the Molecule article lifecycle and public projection.
package article

import (
	"encoding/json"
	"errors"
	"slices"
	"strings"
	"unicode/utf16"
)

const (
	Draft     = "draft"
	Published = "published"
)

var (
	ErrNotFound  = errors.New("article: article not found")
	ErrNotAuthor = errors.New("article: only the author can change this article")
)

type Invalid string

func (e Invalid) Error() string { return string(e) }

type Author struct {
	ID       string  `json:"id"`
	Username *string `json:"username"`
	Name     *string `json:"name"`
	Bio      *string `json:"bio"`
	Avatar   *string `json:"avatar"`
}

type Article struct {
	ID             string         `json:"id"`
	Slug           string         `json:"slug"`
	Title          string         `json:"title"`
	Description    string         `json:"description"`
	Body           string         `json:"body"`
	TagList        []string       `json:"tagList"`
	AuthorID       string         `json:"authorId"`
	Author         *Author        `json:"author,omitempty"`
	Status         string         `json:"status"`
	PublishedAt    *string        `json:"publishedAt"`
	Metadata       map[string]any `json:"metadata,omitempty"`
	CreatedAt      string         `json:"createdAt"`
	UpdatedAt      string         `json:"updatedAt"`
	FavoritesCount int            `json:"favoritesCount"`
	Favorited      bool           `json:"favorited"`
}

// SlugPolicy selects whether an edit can replace an existing permalink.
type SlugPolicy string

const (
	Regenerate   SlugPolicy = ""
	KeepSlug     SlugPolicy = "always"
	KeepIfPublic SlugPolicy = "published"
)

func (p *SlugPolicy) UnmarshalJSON(value []byte) error {
	switch string(value) {
	case "true":
		*p = KeepSlug
	case "false":
		*p = Regenerate
	case `"published"`:
		*p = KeepIfPublic
	default:
		return Invalid("preserveSlug: Invalid input")
	}
	return nil
}

type Input struct {
	Title        *string        `json:"title"`
	Description  *string        `json:"description"`
	Body         *string        `json:"body"`
	TagList      *[]string      `json:"tagList"`
	Status       *string        `json:"status"`
	PreserveSlug SlugPolicy     `json:"preserveSlug"`
	Metadata     map[string]any `json:"metadata"`
}

type Filter struct {
	ViewerID, AuthorID, FavoritedBy, Tag, Status, Query string
	Limit, Offset                                       int
}

type Page struct {
	Data   []Article `json:"data"`
	Total  int64     `json:"total"`
	Limit  int       `json:"limit"`
	Offset int       `json:"offset"`
}

type TagCount struct {
	Tag   string `json:"tag"`
	Count int    `json:"count"`
}

func (in Input) fields(create bool) (map[string]any, []string, error) {
	values := make(map[string]any)
	for _, field := range []struct {
		name     string
		value    *string
		max      int
		nonempty bool
	}{
		{"title", in.Title, 300, true},
		{"description", in.Description, 1_000, false},
		{"body", in.Body, 200_000, true},
	} {
		if field.value == nil {
			if create && field.nonempty {
				return nil, nil, Invalid(field.name + ": Required")
			}
			continue
		}
		value := *field.value
		if field.nonempty {
			value = strings.TrimSpace(value)
		}
		if field.nonempty && value == "" || len(utf16.Encode([]rune(value))) > field.max {
			return nil, nil, Invalid(field.name + ": Invalid length")
		}
		values[field.name] = value
	}
	if in.Status != nil && *in.Status != Draft && *in.Status != Published {
		return nil, nil, Invalid("status: Invalid publication state")
	}
	if in.Metadata != nil {
		encoded, err := json.Marshal(in.Metadata)
		if err != nil || len(utf16.Encode([]rune(string(encoded)))) > 16_384 {
			return nil, nil, Invalid("metadata: metadata must be at most 16 KB serialized")
		}
		values["metadata"] = string(encoded)
	}
	if in.TagList == nil {
		return values, nil, nil
	}
	if len(*in.TagList) > 20 {
		return nil, nil, Invalid("tagList: Too many tags")
	}
	tags := make([]string, 0, len(*in.TagList))
	for _, tag := range *in.TagList {
		tag = strings.TrimSpace(tag)
		if tag == "" || len(utf16.Encode([]rune(tag))) > 50 {
			return nil, nil, Invalid("tagList: Invalid tag length")
		}
		if !slices.Contains(tags, tag) {
			tags = append(tags, tag)
		}
	}
	return values, tags, nil
}
