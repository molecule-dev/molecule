package forumthread

import (
	"context"
	"errors"
	"strings"
	"time"
	"unicode/utf16"

	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/core/permissions"
	"github.com/molecule-dev/molecule/go/internal/resourcewire"
	"github.com/molecule-dev/molecule/go/internal/uuid"
	"github.com/molecule-dev/molecule/go/utilities/slug"
)

const threads = "forum_threads"
const replies = "forum_replies"
const votes = "forum_votes"
const maxCount = 2147483647

type Service struct {
	store  database.TransactionalDataStore
	access permissions.Provider
	clock  func() time.Time
}

func New(store database.TransactionalDataStore, access permissions.Provider, clock func() time.Time) *Service {
	if clock == nil {
		clock = time.Now
	}
	return &Service{store: store, access: access, clock: clock}
}

func (s *Service) List(ctx context.Context, query Query) (Page, error) {
	if query.Page == 0 {
		query.Page = 1
	}
	if query.Limit == 0 {
		query.Limit = 25
	}
	if query.Page < 1 || query.Page > maxCount/100 || query.Limit < 1 || query.Limit > 100 ||
		query.CategoryID != "" && !uuid.Valid(query.CategoryID) || query.Status != "" && !validStatus(query.Status) {
		return Page{}, ErrInput
	}
	var where []database.Condition
	if query.CategoryID != "" {
		where = append(where, equal("category_id", query.CategoryID))
	}
	if query.Status != "" {
		where = append(where, equal("status", string(query.Status)))
	}
	order := []database.Order{{Field: "last_activity_at", Descending: true, Chronological: true}, {Field: "id"}}
	switch query.Sort {
	case "", "recent":
	case "pinned":
		order = append([]database.Order{{Field: "is_pinned", Descending: true}}, order...)
	case "top":
		order = append([]database.Order{{Field: "vote_score", Descending: true}}, order...)
	default:
		return Page{}, ErrInput
	}
	rows, err := s.store.FindMany(ctx, threads, database.FindOptions{Where: where, Order: order, Limit: &query.Limit, Offset: (query.Page - 1) * query.Limit})
	if err != nil {
		return Page{}, err
	}
	total, err := s.store.Count(ctx, threads, where)
	if err != nil {
		return Page{}, err
	}
	out := Page{Data: make([]Thread, 0, len(rows)), Total: total}
	for _, row := range rows {
		out.Data = append(out.Data, decodeThread(row))
	}
	return out, nil
}

func (s *Service) Read(ctx context.Context, id string, countView bool) (Thread, error) {
	if !countView {
		row, err := find(ctx, s.store, threads, id)
		return decodeThread(row), err
	}
	var out Thread
	err := s.lock(ctx, threads, id, func(ctx context.Context, tx database.DataStore, row database.Record) error {
		out = decodeThread(row)
		_, err := tx.UpdateByID(ctx, threads, id, database.Record{"view_count": min(maxCount, out.ViewCount+1)})
		return err
	})
	return out, err
}

// IncrementViewCount records a view without fetching a thread for its caller.
func (s *Service) IncrementViewCount(ctx context.Context, id string) error {
	_, err := s.Read(ctx, id, true)
	if errors.Is(err, ErrNotFound) {
		return nil
	}
	return err
}

func (s *Service) Create(ctx context.Context, user string, input NewThread) (Thread, error) {
	if !uuid.Valid(user) {
		return Thread{}, ErrUnauthorized
	}
	if !valid(input.Title, 255) || !valid(input.Body, 50_000) || input.CategoryID != nil && !uuid.Valid(*input.CategoryID) {
		return Thread{}, ErrInput
	}
	id, now := uuid.New(), s.clock().UTC()
	urlSlug := slug.Slugify(input.Title, slug.Options{MaxLength: 120})
	if urlSlug == "" {
		urlSlug = "thread-" + id[:8]
	}
	result, err := s.store.Create(ctx, threads, database.Record{"id": id, "author_id": user, "category_id": input.CategoryID,
		"title": input.Title, "body": input.Body, "slug": urlSlug, "status": string(Open), "is_pinned": false,
		"vote_score": 0, "view_count": 0, "reply_count": 0, "created_at": now, "updated_at": now, "last_activity_at": now})
	return decodeThread(result.Data), err
}

func (s *Service) Update(ctx context.Context, user, id string, input UpdateThread) (Thread, error) {
	if !uuid.Valid(user) {
		return Thread{}, ErrUnauthorized
	}
	values, err := input.values()
	if err != nil {
		return Thread{}, err
	}
	isModerator := s.moderator(ctx, user)
	if (input.Status != nil || input.Pinned != nil) && !isModerator {
		return Thread{}, ErrNotFound
	}
	var out Thread
	err = s.lock(ctx, threads, id, func(ctx context.Context, tx database.DataStore, row database.Record) error {
		if resourcewire.ID(row["author_id"]) != user && !isModerator {
			return ErrNotFound
		}
		if len(values) == 0 {
			out = decodeThread(row)
			return nil
		}
		values["updated_at"] = s.clock().UTC()
		updated, err := tx.UpdateByID(ctx, threads, id, values)
		out = decodeThread(updated.Data)
		return err
	})
	return out, err
}

func (s *Service) Delete(ctx context.Context, user, id string) error {
	if !uuid.Valid(user) {
		return ErrUnauthorized
	}
	isModerator := s.moderator(ctx, user)
	return s.lock(ctx, threads, id, func(ctx context.Context, tx database.DataStore, row database.Record) error {
		if resourcewire.ID(row["author_id"]) != user && !isModerator {
			return ErrNotFound
		}
		if _, err := tx.DeleteMany(ctx, votes, []database.Condition{equal("target_type", string(ThreadVote)), equal("target_id", id)}); err != nil {
			return err
		}
		const limit = 100
		for offset := 0; ; offset += limit {
			batch := limit
			children, err := tx.FindMany(ctx, replies, database.FindOptions{Where: []database.Condition{equal("thread_id", id)},
				Select: []string{"id"}, Order: []database.Order{{Field: "id"}}, Limit: &batch, Offset: offset})
			if err != nil {
				return err
			}
			if len(children) == 0 {
				break
			}
			ids := make([]string, len(children))
			for i, child := range children {
				ids[i] = resourcewire.ID(child["id"])
			}
			if _, err := tx.DeleteMany(ctx, votes, []database.Condition{equal("target_type", string(ReplyVote)),
				{Field: "target_id", Operator: database.In, Value: ids}}); err != nil {
				return err
			}
		}
		_, err := tx.DeleteByID(ctx, threads, id)
		return err
	})
}

func (s *Service) moderator(ctx context.Context, user string) bool {
	return permissions.UserAllowed(ctx, s.access, user, "moderate", "forum-thread")
}

func (s *Service) lock(ctx context.Context, table, id string, action func(context.Context, database.DataStore, database.Record) error) error {
	if !uuid.Valid(id) {
		return ErrNotFound
	}
	return s.store.WithinTransaction(ctx, func(ctx context.Context, tx database.DataStore) error {
		row, err := locked(ctx, tx, table, id)
		if err != nil {
			return err
		}
		return action(ctx, tx, row)
	})
}

func locked(ctx context.Context, tx database.DataStore, table, id string) (database.Record, error) {
	result, err := tx.UpdateMany(ctx, table, []database.Condition{equal("id", id)}, database.Record{"id": id})
	if err != nil {
		return nil, err
	}
	if result.Affected != 1 {
		return nil, ErrNotFound
	}
	return find(ctx, tx, table, id)
}

func find(ctx context.Context, query database.DataStore, table, id string) (database.Record, error) {
	if !uuid.Valid(id) {
		return nil, ErrNotFound
	}
	row, err := query.FindByID(ctx, table, id)
	if err == nil && row == nil {
		return nil, ErrNotFound
	}
	return row, err
}

func (input UpdateThread) values() (database.Record, error) {
	data := make(database.Record)
	if input.Title != nil {
		if !valid(*input.Title, 255) {
			return nil, ErrInput
		}
		data["title"] = *input.Title
	}
	if input.Body != nil {
		if !valid(*input.Body, 50_000) {
			return nil, ErrInput
		}
		data["body"] = *input.Body
	}
	if input.CategoryID.Set {
		if input.CategoryID.Value != nil && !uuid.Valid(*input.CategoryID.Value) {
			return nil, ErrInput
		}
		data["category_id"] = input.CategoryID.Value
	}
	if input.Status != nil {
		if !validStatus(*input.Status) {
			return nil, ErrInput
		}
		data["status"] = string(*input.Status)
	}
	if input.Pinned != nil {
		data["is_pinned"] = *input.Pinned
	}
	return data, nil
}

func validStatus(status Status) bool {
	return status == Open || status == Closed || status == Locked || status == Archived
}
func valid(body string, maximum int) bool {
	return strings.TrimSpace(body) != "" && !strings.ContainsRune(body, 0) && len(utf16.Encode([]rune(body))) <= maximum
}

func decodeThread(row database.Record) Thread {
	return Thread{ID: resourcewire.ID(row["id"]), AuthorID: resourcewire.ID(row["author_id"]), CategoryID: resourcewire.OptionalID(row["category_id"]),
		Title: text(row["title"]), Body: text(row["body"]), Slug: text(row["slug"]), Status: Status(text(row["status"])), Pinned: resourcewire.Bool(row["is_pinned"]),
		VoteScore: count(row["vote_score"]), ReplyCount: count(row["reply_count"]), ViewCount: count(row["view_count"]),
		LastActivity: resourcewire.Time(row["last_activity_at"]), CreatedAt: resourcewire.Time(row["created_at"]), UpdatedAt: resourcewire.Time(row["updated_at"])}
}

func equal(field string, value any) database.Condition {
	return database.Condition{Field: field, Operator: database.Equal, Value: value}
}
func text(value any) string { str, _ := value.(string); return str }
func count(value any) int64 {
	switch number := value.(type) {
	case int64:
		return number
	case int32:
		return int64(number)
	case int16:
		return int64(number)
	default:
		return 0
	}
}
