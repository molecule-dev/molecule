package article

import (
	"context"
	"strings"
	"unicode"

	"github.com/molecule-dev/molecule/go/core/search"
	"github.com/molecule-dev/molecule/go/internal/resourcewire"
	"github.com/molecule-dev/molecule/go/internal/uuid"
)

func articleSchema() search.Schema {
	return search.Schema{
		Fields:     map[string]search.FieldType{"title": search.Text, "description": search.Text, "body": search.Text, "tagList": search.Text},
		Searchable: []string{"title", "description", "body", "tagList"},
	}
}

// Keep the optional index aligned with committed, publicly visible content.
func (s *Service) refreshSearch(ctx context.Context, id string) {
	provider := s.cfg.Search
	if provider == nil {
		return
	}
	s.indexing.Lock()
	defer s.indexing.Unlock()
	row, err := s.store.FindByID(ctx, table, id)
	if err != nil {
		return
	}
	if row == nil || statusOf(row) != Published {
		_ = provider.Delete(ctx, table, id)
		return
	}
	if err := provider.CreateIndex(ctx, table, articleSchema()); err != nil {
		return
	}
	tags, _ := resourcewire.DecodeJSON[[]string](row["tagList"])
	_ = provider.Index(ctx, table, search.Document{ID: id, Fields: map[string]any{
		"title": text(row["title"]), "description": text(row["description"]), "body": text(row["body"]), "tagList": tags,
	}})
}

func (s *Service) indexedMatches(ctx context.Context, query string) ([]string, bool) {
	provider := s.cfg.Search
	if provider == nil || strings.IndexFunc(query, searchToken) < 0 || provider.CreateIndex(ctx, table, articleSchema()) != nil {
		return nil, false
	}
	const pageSize = 100
	var matches []string
	seen := make(map[string]bool)
	for page := 1; ; page++ {
		found, err := provider.Search(ctx, table, search.Query{Text: query, Page: page, PerPage: pageSize})
		if err != nil {
			return nil, false
		}
		previous := len(matches)
		for _, hit := range found.Hits {
			if uuid.Valid(hit.ID) && !seen[hit.ID] {
				matches = append(matches, hit.ID)
				seen[hit.ID] = true
			}
		}
		if len(found.Hits) == 0 || int64(len(matches)) >= found.Total || len(found.Hits) < pageSize {
			return matches, true
		}
		if len(matches) == previous {
			return nil, false
		}
	}
}

func searchToken(value rune) bool { return unicode.IsLetter(value) || unicode.IsNumber(value) }
