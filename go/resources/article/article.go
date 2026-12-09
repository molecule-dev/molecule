package article

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"sync"
	"time"

	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/core/search"
	"github.com/molecule-dev/molecule/go/infrastructure/resource"
	"github.com/molecule-dev/molecule/go/internal/resourcewire"
	"github.com/molecule-dev/molecule/go/internal/uuid"
	"github.com/molecule-dev/molecule/go/utilities/slug"
)

const (
	table    = "articles"
	tagTable = "article_tags"
)

type Options struct {
	Follows, Reactions, Comments bool
	Clock                        func() time.Time
	Search                       search.Provider
}

type Service struct {
	store    database.TransactionalDataStore
	cfg      Options
	indexing sync.Mutex
}

func New(store database.TransactionalDataStore, options Options) *Service {
	if options.Clock == nil {
		options.Clock = time.Now
	}
	return &Service{store: store, cfg: options}
}

func (s *Service) Create(ctx context.Context, author string, in Input) (Article, error) {
	if !uuid.Valid(author) {
		return Article{}, ErrNotAuthor
	}
	fields, tags, err := in.fields(true)
	if err != nil {
		return Article{}, err
	}
	if tags == nil {
		tags = []string{}
	}
	var result Article
	err = s.store.WithinTransaction(ctx, func(ctx context.Context, tx database.DataStore) error {
		now, err := s.creationTime(ctx, tx)
		if err != nil {
			return err
		}
		if _, ok := fields["description"]; !ok {
			fields["description"] = ""
		}
		fields["id"], fields["authorId"], fields["createdAt"], fields["updatedAt"] = uuid.New(), author, now, now
		fields["status"] = Published
		if in.Status != nil {
			fields["status"] = *in.Status
		}
		if fields["status"] == Published {
			fields["publishedAt"] = now
		}
		fields["slug"], err = uniqueSlug(ctx, tx, *in.Title, "")
		if err != nil {
			return err
		}
		encoded, _ := json.Marshal(tags)
		fields["tagList"] = string(encoded)
		created, err := tx.Create(ctx, table, fields)
		if err != nil {
			return err
		}
		if err := writeTags(ctx, tx, resourcewire.ID(fields["id"]), tags, now); err != nil {
			return err
		}
		result, err = s.hydrateOne(ctx, tx, created.Data, author)
		return err
	})
	if err == nil {
		s.refreshSearch(ctx, result.ID)
	}
	return result, err
}

func (s *Service) Read(ctx context.Context, permalink, viewer string) (Article, error) {
	return s.read(ctx, eq("slug", permalink), viewer)
}

// ReadByID resolves the article's immutable identity with the same draft
// visibility and viewer-specific fields as a permalink lookup.
func (s *Service) ReadByID(ctx context.Context, id, viewer string) (Article, error) {
	if !uuid.Valid(id) {
		return Article{}, ErrNotFound
	}
	return s.read(ctx, eq("id", strings.ToLower(id)), viewer)
}

func (s *Service) read(ctx context.Context, where database.Condition, viewer string) (Article, error) {
	row, err := findWhere(ctx, s.store, where, false)
	if err != nil {
		return Article{}, err
	}
	if !canRead(row, viewer) {
		return Article{}, ErrNotFound
	}
	return s.hydrateOne(ctx, s.store, row, viewer)
}

func (s *Service) Update(ctx context.Context, permalink, author string, in Input) (Article, error) {
	fields, tags, err := in.fields(false)
	if err != nil {
		return Article{}, err
	}
	var result Article
	err = s.store.WithinTransaction(ctx, func(ctx context.Context, tx database.DataStore) error {
		if err := lockSequence(ctx, tx); err != nil {
			return err
		}
		row, err := find(ctx, tx, permalink, true)
		if err != nil {
			return err
		}
		if err := canChange(row, author); err != nil {
			return err
		}
		id := resourcewire.ID(row["id"])
		now := nextTime(s.cfg.Clock(), row["updatedAt"])
		fields["updatedAt"] = now
		if in.Title != nil && fields["title"] != row["title"] && !keepSlug(in.PreserveSlug, row) {
			fields["slug"], err = uniqueSlug(ctx, tx, *in.Title, id)
			if err != nil {
				return err
			}
		}
		if in.Status != nil && *in.Status != statusOf(row) {
			fields["status"], fields["publishedAt"] = *in.Status, nil
			if *in.Status == Published {
				fields["publishedAt"] = now
			}
		}
		if tags != nil {
			if err := writeTags(ctx, tx, id, tags, now); err != nil {
				return err
			}
			encoded, _ := json.Marshal(tags)
			fields["tagList"] = string(encoded)
		}
		changed, err := tx.UpdateByID(ctx, table, id, fields)
		if err != nil {
			return err
		}
		result, err = s.hydrateOne(ctx, tx, changed.Data, author)
		return err
	})
	if err == nil {
		s.refreshSearch(ctx, result.ID)
	}
	return result, err
}

func (s *Service) Delete(ctx context.Context, permalink, author string) error {
	var id string
	err := s.store.WithinTransaction(ctx, func(ctx context.Context, tx database.DataStore) error {
		row, err := find(ctx, tx, permalink, true)
		if err != nil {
			return err
		}
		if err := canChange(row, author); err != nil {
			return err
		}
		id = resourcewire.ID(row["id"])
		attached := []database.Condition{
			{Field: "resourceType", Operator: database.In, Value: []string{"article", "articles"}},
			{Field: "resourceId", Operator: database.In, Value: []string{id, permalink}},
		}
		if s.cfg.Comments {
			if _, err := tx.DeleteMany(ctx, "comments", attached); err != nil {
				return err
			}
		}
		if s.cfg.Reactions {
			if _, err := tx.DeleteMany(ctx, "reactions", attached); err != nil {
				return err
			}
		}
		_, err = tx.DeleteByID(ctx, table, id)
		return err
	})
	if err == nil {
		s.refreshSearch(ctx, id)
	}
	return err
}

// AuthorizeParent shares the article's publication and ownership rules with
// reactions and comments. Mutation policies lock the matching article first.
func AuthorizeParent(ctx context.Context, store database.DataStore, req resource.AccessRequest) (string, error) {
	row, err := findReference(ctx, store, req.ResourceID, req.Action != resource.Read)
	if err != nil || row == nil {
		return "", err
	}
	allowed := false
	switch req.Action {
	case resource.Create:
		allowed = statusOf(row) == Published
	case resource.Moderate:
		allowed = req.ViewerID != "" && req.ViewerID == resourcewire.ID(row["authorId"])
	default:
		allowed = canRead(row, req.ViewerID)
	}
	if !allowed {
		return "", nil
	}
	return resourcewire.ID(row["id"]), nil
}

func findReference(ctx context.Context, store database.DataStore, value string, lock bool) (database.Record, error) {
	if uuid.Valid(value) {
		row, err := findWhere(ctx, store, eq("id", value), lock)
		if err != nil || row != nil {
			return row, err
		}
	}
	return find(ctx, store, value, lock)
}

func find(ctx context.Context, store database.DataStore, permalink string, lock bool) (database.Record, error) {
	return findWhere(ctx, store, eq("slug", permalink), lock)
}

func findWhere(ctx context.Context, store database.DataStore, where database.Condition, lock bool) (database.Record, error) {
	row, err := store.FindOne(ctx, table, []database.Condition{where})
	if err != nil || row == nil || !lock {
		return row, err
	}
	id := resourcewire.ID(row["id"])
	locked, err := store.UpdateMany(ctx, table, []database.Condition{where, eq("id", id)}, database.Record{"id": id})
	if err != nil || locked.Affected == 0 {
		return nil, err
	}
	return store.FindByID(ctx, table, id)
}

func canRead(row database.Record, viewer string) bool {
	return row != nil && (statusOf(row) == Published || viewer != "" && resourcewire.ID(row["authorId"]) == viewer)
}

func canChange(row database.Record, user string) error {
	if !canRead(row, user) {
		return ErrNotFound
	}
	if user == "" || resourcewire.ID(row["authorId"]) != user {
		return ErrNotAuthor
	}
	return nil
}

func statusOf(row database.Record) string {
	if row["status"] == Draft {
		return Draft
	}
	return Published
}

func keepSlug(policy SlugPolicy, row database.Record) bool {
	return policy == KeepSlug || policy == KeepIfPublic && (statusOf(row) == Published || row["publishedAt"] != nil)
}

func writeTags(ctx context.Context, tx database.DataStore, id string, tags []string, stamp time.Time) error {
	if _, err := tx.DeleteMany(ctx, tagTable, []database.Condition{eq("articleId", id)}); err != nil {
		return err
	}
	for i, tag := range tags {
		if _, err := tx.Create(ctx, tagTable, database.Record{"id": uuid.New(), "articleId": id, "tag": tag, "position": i, "createdAt": stamp}); err != nil {
			return err
		}
	}
	return nil
}

func uniqueSlug(ctx context.Context, store database.DataStore, title, except string) (string, error) {
	return slug.Unique(ctx, title, func(ctx context.Context, candidate string) (bool, error) {
		if candidate == "feed" || candidate == "tags" {
			return true, nil
		}
		row, err := find(ctx, store, candidate, false)
		return row != nil && resourcewire.ID(row["id"]) != except, err
	}, slug.UniqueOptions{Options: slug.Options{MaxLength: 255}, Fallback: "article"})
}

func lockSequence(ctx context.Context, tx database.DataStore) error {
	lock, err := tx.UpdateMany(ctx, "article_write_lock", []database.Condition{eq("id", "articles")}, database.Record{"id": "articles"})
	if err == nil && lock.Affected != 1 {
		err = errors.New("article: write sequence was not initialized")
	}
	return err
}

func (s *Service) creationTime(ctx context.Context, tx database.DataStore) (time.Time, error) {
	if err := lockSequence(ctx, tx); err != nil {
		return time.Time{}, err
	}
	one := 1
	rows, err := tx.FindMany(ctx, table, database.FindOptions{Select: []string{"createdAt"}, Limit: &one, Order: articleOrder})
	if err != nil || len(rows) == 0 {
		return s.cfg.Clock().UTC().Truncate(time.Millisecond), err
	}
	return nextTime(s.cfg.Clock(), rows[0]["createdAt"]), nil
}

func nextTime(now time.Time, previous any) time.Time {
	date, _ := time.Parse(time.RFC3339Nano, resourcewire.Time(previous))
	now = now.UTC().Truncate(time.Millisecond)
	if !now.After(date) {
		return date.Add(time.Millisecond)
	}
	return now
}
