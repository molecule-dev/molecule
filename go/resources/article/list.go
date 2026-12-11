package article

import (
	"context"
	"encoding/json"
	"slices"
	"strings"

	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/internal/resourcewire"
	"github.com/molecule-dev/molecule/go/internal/uuid"
	"github.com/molecule-dev/molecule/go/resources/user"
	"github.com/molecule-dev/molecule/go/utilities/validation"
	"golang.org/x/text/collate"
	"golang.org/x/text/language"
)

var articleOrder = []database.Order{{Field: "createdAt", Descending: true, Chronological: true}, {Field: "id", Descending: true}}

func (s *Service) List(ctx context.Context, filter Filter) (Page, error) {
	page := makePage(filter.Limit, filter.Offset)
	var where []database.Condition
	viewer, author := filter.ViewerID, filter.AuthorID
	switch filter.Status {
	case "", Published:
		where = append(where, eq("status", Published))
	case Draft:
		if !uuid.Valid(viewer) || author != "" && author != viewer {
			return page, nil
		}
		author = viewer
		where = append(where, eq("status", Draft))
	case "all":
		if uuid.Valid(viewer) && (author == "" || author == viewer) {
			author = viewer
		} else {
			where = append(where, eq("status", Published))
		}
	default:
		return page, Invalid(invalidFilterStatus)
	}
	if author != "" {
		if !uuid.Valid(author) {
			return page, nil
		}
		where = append(where, eq("authorId", author))
	}
	if filter.Tag != "" {
		matches, err := projectedIDs(ctx, s.store, tagTable, "articleId", []database.Condition{eq("tag", filter.Tag)})
		if err != nil || len(matches) == 0 {
			return page, err
		}
		where = append(where, inIDs("id", matches))
	}
	if filter.FavoritedBy != "" {
		if !s.cfg.Reactions || !uuid.Valid(filter.FavoritedBy) {
			return page, nil
		}
		matches, err := projectedIDs(ctx, s.store, "reactions", "resourceId", append(favorites(), eq("userId", filter.FavoritedBy)))
		if err != nil || len(matches) == 0 {
			return page, err
		}
		where = append(where, inIDs("id", matches))
	}
	if query := strings.TrimFunc(filter.Query, validation.JavaScriptWhitespace); query != "" {
		var matches []string
		var indexed bool
		if filter.Status == "" || filter.Status == Published {
			matches, indexed = s.indexedMatches(ctx, query)
		}
		if !indexed {
			var err error
			matches, err = s.literalMatches(ctx, query, where)
			if err != nil {
				return page, err
			}
		}
		if len(matches) == 0 {
			return page, nil
		}
		where = append(where, inIDs("id", matches))
	}
	return s.page(ctx, where, viewer, page)
}

func (s *Service) literalMatches(ctx context.Context, query string, where []database.Condition) ([]string, error) {
	matches := make(map[string]struct{})
	for _, field := range []string{"title", "description", "body", "tagList"} {
		condition := database.Condition{Field: field, Operator: database.ContainsFold, Value: query}
		items, err := projectedIDs(ctx, s.store, table, "id", append(slices.Clone(where), condition))
		if err != nil {
			return nil, err
		}
		for _, item := range items {
			matches[item] = struct{}{}
		}
	}
	ids := make([]string, 0, len(matches))
	for id := range matches {
		ids = append(ids, id)
	}
	return ids, nil
}

func (s *Service) Feed(ctx context.Context, viewer string, limit, offset int) (Page, error) {
	page := makePage(limit, offset)
	if !s.cfg.Follows || !uuid.Valid(viewer) {
		return page, nil
	}
	ids, err := projectedIDs(ctx, s.store, "follows", "targetId", []database.Condition{eq("followerId", viewer), eq("targetType", "user")})
	if err != nil || len(ids) == 0 {
		return page, err
	}
	authors := make([]string, 0, len(ids))
	for _, id := range ids {
		if uuid.Valid(id) {
			authors = append(authors, id)
		}
	}
	if len(authors) == 0 {
		return page, nil
	}
	return s.page(ctx, []database.Condition{inIDs("authorId", authors), eq("status", Published)}, viewer, page)
}

func (s *Service) Tags(ctx context.Context, limit *int) ([]TagCount, error) {
	counts := make(map[string]int)
	pageSize := 500
	opts := database.FindOptions{Select: []string{"articleId", "tag"}, Order: []database.Order{{Field: "id"}}, Limit: &pageSize}
	for {
		tags, err := s.store.FindMany(ctx, tagTable, opts)
		if err != nil {
			return nil, err
		}
		if len(tags) == 0 {
			break
		}
		ids := make([]string, len(tags))
		for i, row := range tags {
			ids[i] = resourcewire.ID(row["articleId"])
		}
		published, err := projectedIDs(ctx, s.store, table, "id", []database.Condition{inIDs("id", ids), eq("status", Published)})
		if err != nil {
			return nil, err
		}
		visible := make(map[string]bool, len(published))
		for _, id := range published {
			visible[id] = true
		}
		for i, row := range tags {
			if visible[ids[i]] {
				counts[text(row["tag"])]++
			}
		}
		if len(tags) < pageSize {
			break
		}
		opts.Offset += len(tags)
	}
	result := make([]TagCount, 0, len(counts))
	for tag, count := range counts {
		result = append(result, TagCount{Tag: tag, Count: count})
	}
	order := collate.New(language.English)
	slices.SortFunc(result, func(a, b TagCount) int {
		if a.Count != b.Count {
			return b.Count - a.Count
		}
		return order.CompareString(a.Tag, b.Tag)
	})
	if limit != nil && len(result) > max(1, *limit) {
		result = result[:max(1, *limit)]
	}
	return result, nil
}

func (s *Service) SetFavorite(ctx context.Context, permalink, viewer string, on bool) (Article, error) {
	if !s.cfg.Reactions || !uuid.Valid(viewer) {
		return Article{}, ErrNotFound
	}
	var article Article
	err := s.store.WithinTransaction(ctx, func(ctx context.Context, tx database.DataStore) error {
		valid, err := resourcewire.LockOwner(ctx, tx, viewer)
		if err != nil {
			return err
		}
		if !valid {
			return ErrNotFound
		}
		row, err := find(ctx, tx, permalink, true)
		if err != nil {
			return err
		}
		if row == nil || statusOf(row) == Draft {
			return ErrNotFound
		}
		id := resourcewire.ID(row["id"])
		where := append(favorites(), eq("resourceId", id), eq("userId", viewer))
		if on {
			now := s.cfg.Clock().UTC()
			_, err = resourcewire.ReadOrCreate(ctx, tx, "reactions", where, database.Record{"id": uuid.New(), "resourceType": "article", "resourceId": id,
				"userId": viewer, "type": "favorite", "createdAt": now, "updatedAt": now})
		} else {
			_, err = tx.DeleteMany(ctx, "reactions", where)
		}
		if err != nil {
			return err
		}
		article, err = s.hydrateOne(ctx, tx, row, viewer)
		return err
	})
	return article, err
}

func (s *Service) page(ctx context.Context, where []database.Condition, viewer string, page Page) (Page, error) {
	rows, err := s.store.FindMany(ctx, table, database.FindOptions{Where: where, Order: articleOrder, Limit: &page.Limit, Offset: page.Offset})
	if err != nil {
		return page, err
	}
	page.Total, err = s.store.Count(ctx, table, where)
	if err != nil {
		return page, err
	}
	page.Data, err = s.hydrate(ctx, s.store, rows, viewer)
	return page, err
}

func (s *Service) hydrateOne(ctx context.Context, store database.DataStore, row database.Record, viewer string) (Article, error) {
	articles, err := s.hydrate(ctx, store, []database.Record{row}, viewer)
	if err != nil {
		return Article{}, err
	}
	return articles[0], nil
}

func (s *Service) hydrate(ctx context.Context, store database.DataStore, rows []database.Record, viewer string) ([]Article, error) {
	result := make([]Article, len(rows))
	if len(rows) == 0 {
		return result, nil
	}
	ids := make([]string, len(rows))
	authors := make([]string, len(rows))
	for i, row := range rows {
		a := decodeArticle(row)
		result[i], ids[i], authors[i] = a, a.ID, a.AuthorID
	}
	byAuthor, err := user.GetPublicProfiles(ctx, store, authors, "")
	if err != nil {
		return nil, err
	}
	byID := make(map[string]*Article, len(result))
	for i := range result {
		entry := &result[i]
		entry.Author = byAuthor[entry.AuthorID]
		byID[entry.ID] = entry
	}
	if !s.cfg.Reactions {
		return result, nil
	}
	err = scanRows(ctx, store, "reactions", database.FindOptions{Where: append(favorites(), inIDs("resourceId", ids)), Select: []string{"resourceId", "userId"}}, func(row database.Record) {
		entry := byID[resourcewire.ID(row["resourceId"])]
		entry.FavoritesCount++
		entry.Favorited = entry.Favorited || viewer != "" && resourcewire.ID(row["userId"]) == viewer
	})
	return result, err
}

func decodeArticle(row database.Record) Article {
	a := Article{ID: resourcewire.ID(row["id"]), AuthorID: resourcewire.ID(row["authorId"]), Slug: text(row["slug"]), Title: text(row["title"]),
		Description: text(row["description"]), Body: text(row["body"]), Status: statusOf(row), CreatedAt: resourcewire.Time(row["createdAt"]), UpdatedAt: resourcewire.Time(row["updatedAt"]), TagList: []string{}}
	var tags []any
	if json.Unmarshal([]byte(text(row["tagList"])), &tags) == nil {
		for _, value := range tags {
			if tag, ok := value.(string); ok {
				a.TagList = append(a.TagList, tag)
			}
		}
	}
	if raw, ok := row["metadata"].(map[string]any); ok {
		a.Metadata = raw
	} else if err := json.Unmarshal([]byte(text(row["metadata"])), &a.Metadata); err != nil {
		a.Metadata = nil
	}
	if a.Status == Published {
		a.PublishedAt = resourcewire.OptionalTime(row["publishedAt"])
		if a.PublishedAt == nil {
			a.PublishedAt = &a.CreatedAt
		}
	}
	return a
}

func makePage(limit, offset int) Page {
	if limit == 0 {
		limit = 20
	}
	return Page{Data: []Article{}, Limit: min(100, max(1, limit)), Offset: max(0, offset)}
}

func favorites() []database.Condition {
	return []database.Condition{eq("resourceType", "article"), eq("type", "favorite")}
}

func projectedIDs(ctx context.Context, store database.DataStore, table, field string, where []database.Condition) ([]string, error) {
	var ids []string
	err := scanRows(ctx, store, table, database.FindOptions{Where: where, Select: []string{field}}, func(row database.Record) {
		ids = append(ids, resourcewire.ID(row[field]))
	})
	return ids, err
}

func scanRows(ctx context.Context, store database.DataStore, table string, options database.FindOptions, consume func(database.Record)) error {
	count := 1_000
	options.Limit, options.Order = &count, []database.Order{{Field: "id"}}
	for {
		rows, err := store.FindMany(ctx, table, options)
		if err != nil {
			return err
		}
		for _, row := range rows {
			consume(row)
		}
		if len(rows) < count {
			return nil
		}
		options.Offset += len(rows)
	}
}

func eq(field string, value any) database.Condition {
	return database.Condition{Field: field, Operator: database.Equal, Value: value}
}

func inIDs(field string, ids []string) database.Condition {
	return database.Condition{Field: field, Operator: database.In, Value: ids}
}

func text(value any) string { s, _ := value.(string); return s }
