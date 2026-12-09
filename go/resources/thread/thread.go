package thread

import (
	"context"
	"errors"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/internal/resourcewire"
	"github.com/molecule-dev/molecule/go/internal/uuid"
)

const threads = "threads"
const messages = "thread_messages"
const reads = "thread_read_status"

type Service struct {
	store database.TransactionalDataStore
	query database.Executor
	clock func() time.Time
}

func New(store database.TransactionalDataStore, query database.Executor, clock func() time.Time) *Service {
	if clock == nil {
		clock = time.Now
	}
	return &Service{store: store, query: query, clock: clock}
}

func (s *Service) Create(ctx context.Context, user string, input Create) (Thread, error) {
	if !uuid.Valid(user) {
		return Thread{}, ErrUnauthorized
	}
	if !valid(input.Title, maxTitleLength) || input.ResourceType != nil && !validReference(*input.ResourceType) ||
		input.ResourceID != nil && !validReference(*input.ResourceID) {
		return Thread{}, ErrInput
	}
	now := s.clock().UTC()
	row, err := s.store.Create(ctx, threads, database.Record{"id": uuid.New(), "creatorId": user, "title": input.Title,
		"resourceType": input.ResourceType, "resourceId": input.ResourceID, "closed": false, "createdAt": now, "updatedAt": now})
	return fromThread(row.Data), err
}

func (s *Service) Read(ctx context.Context, user, id string) (Thread, error) {
	return ownedThread(ctx, s.store, user, id)
}

func (s *Service) List(ctx context.Context, user string, query Query) (Page[Thread], error) {
	if !uuid.Valid(user) {
		return Page[Thread]{}, ErrUnauthorized
	}
	limit, offset := pageLimits(query.Limit, query.Offset, 20)
	where := []database.Condition{equal("creatorId", user)}
	if query.ResourceType != "" {
		where = append(where, equal("resourceType", query.ResourceType))
	}
	if query.ResourceID != "" {
		where = append(where, equal("resourceId", query.ResourceID))
	}
	if query.Closed != nil {
		where = append(where, equal("closed", *query.Closed))
	}
	return page(ctx, s.store, threads, where, []database.Order{{Field: "updatedAt", Descending: true, Chronological: true}, {Field: "id"}}, limit, offset, fromThread)
}

func (s *Service) Update(ctx context.Context, user, id string, input Update) (Thread, error) {
	if input.Title != nil && !valid(*input.Title, maxTitleLength) {
		return Thread{}, ErrInput
	}
	var result Thread
	err := s.lock(ctx, user, id, func(ctx context.Context, tx database.DataStore, current Thread) error {
		values := database.Record{"updatedAt": after(s.clock(), current.UpdatedAt)}
		if input.Title != nil {
			values["title"] = *input.Title
		}
		if input.Closed != nil {
			values["closed"] = *input.Closed
		}
		updated, err := tx.UpdateByID(ctx, threads, id, values)
		result = fromThread(updated.Data)
		return err
	})
	return result, err
}

func (s *Service) Delete(ctx context.Context, user, id string) error {
	if !uuid.Valid(user) {
		return ErrUnauthorized
	}
	if !uuid.Valid(id) {
		return ErrNotFound
	}
	result, err := s.store.DeleteMany(ctx, threads, ownerScope(user, id))
	return affected(result, err)
}

func (s *Service) AddMessage(ctx context.Context, user, id, body string) (Message, error) {
	if !valid(body, maxMessageLength) {
		return Message{}, ErrInput
	}
	var result Message
	err := s.lock(ctx, user, id, func(ctx context.Context, tx database.DataStore, parent Thread) error {
		if parent.Closed {
			return ErrNotFound
		}
		now := after(s.clock(), parent.UpdatedAt)
		one := 1
		last, err := tx.FindMany(ctx, messages, database.FindOptions{Where: []database.Condition{equal("threadId", id)},
			Select: []string{"createdAt"}, Order: []database.Order{{Field: "createdAt", Descending: true, Chronological: true}}, Limit: &one})
		if err != nil {
			return err
		}
		if len(last) > 0 {
			now = after(now, resourcewire.Time(last[0]["createdAt"]))
		}
		row, err := tx.Create(ctx, messages, database.Record{"id": uuid.New(), "userId": user, "threadId": id, "body": body,
			"createdAt": now, "updatedAt": now})
		if err != nil {
			return err
		}
		if _, err := tx.UpdateByID(ctx, threads, id, database.Record{"updatedAt": now}); err != nil {
			return err
		}
		result = fromMessage(row.Data)
		return nil
	})
	return result, err
}

func (s *Service) Messages(ctx context.Context, user, id string, limit, offset int) (Page[Message], error) {
	var result Page[Message]
	limit, offset = pageLimits(limit, offset, 50)
	err := s.store.WithinTransaction(ctx, func(ctx context.Context, tx database.DataStore) error {
		if _, err := ownedThread(ctx, tx, user, id); err != nil {
			return err
		}
		var err error
		result, err = page(ctx, tx, messages, []database.Condition{equal("threadId", id)},
			[]database.Order{{Field: "createdAt", Chronological: true}, {Field: "id"}}, limit, offset, fromMessage)
		return err
	})
	return result, err
}

func (s *Service) UpdateMessage(ctx context.Context, user, id, body string) (Message, error) {
	if !valid(body, maxMessageLength) {
		return Message{}, ErrInput
	}
	var result Message
	err := s.editMessage(ctx, user, id, func(ctx context.Context, tx database.DataStore, previous Message) error {
		now := after(s.clock(), previous.UpdatedAt)
		row, err := tx.UpdateByID(ctx, messages, id, database.Record{"body": body, "editedAt": now, "updatedAt": now})
		result = fromMessage(row.Data)
		return err
	})
	return result, err
}

func (s *Service) DeleteMessage(ctx context.Context, user, id string) error {
	return s.editMessage(ctx, user, id, func(ctx context.Context, tx database.DataStore, _ Message) error {
		result, err := tx.DeleteMany(ctx, messages, []database.Condition{equal("id", id), equal("userId", user)})
		return affected(result, err)
	})
}

func (s *Service) editMessage(ctx context.Context, user, id string, edit func(context.Context, database.DataStore, Message) error) error {
	if !uuid.Valid(user) {
		return ErrUnauthorized
	}
	if !uuid.Valid(id) {
		return ErrNotFound
	}
	row, err := s.store.FindOne(ctx, messages, []database.Condition{equal("id", id), equal("userId", user)})
	if err != nil {
		return err
	}
	previous := fromMessage(row)
	if previous.ID == "" {
		return ErrNotFound
	}
	return s.lock(ctx, user, previous.ThreadID, func(ctx context.Context, tx database.DataStore, parent Thread) error {
		row, err := tx.FindOne(ctx, messages, []database.Condition{equal("id", id), equal("userId", user), equal("threadId", parent.ID)})
		if err != nil {
			return err
		}
		if row == nil {
			return ErrNotFound
		}
		return edit(ctx, tx, fromMessage(row))
	})
}

func (s *Service) MarkRead(ctx context.Context, user, id, target string) error {
	if !uuid.Valid(target) {
		return ErrNotFound
	}
	return s.lock(ctx, user, id, func(ctx context.Context, tx database.DataStore, _ Thread) error {
		row, err := tx.FindOne(ctx, messages, []database.Condition{equal("id", target), equal("threadId", id)})
		if err != nil {
			return err
		}
		if row == nil {
			return ErrNotFound
		}
		where := []database.Condition{equal("threadId", id), equal("userId", user)}
		previous, err := tx.FindOne(ctx, reads, where)
		if err != nil {
			return err
		}
		now := s.clock().UTC()
		if previous == nil {
			_, err := tx.Create(ctx, reads, database.Record{"threadId": id, "userId": user, "lastReadMessageId": target, "updatedAt": now})
			return err
		}
		lastID := resourcewire.ID(previous["lastReadMessageId"])
		last, err := tx.FindOne(ctx, messages, []database.Condition{equal("id", lastID), equal("threadId", id)})
		if err != nil {
			return err
		}
		if last != nil {
			candidate, old := timestamp(row["createdAt"]), timestamp(last["createdAt"])
			if candidate.Before(old) || candidate.Equal(old) && target <= lastID {
				return nil
			}
		}
		_, err = tx.UpdateMany(ctx, reads, where, database.Record{"lastReadMessageId": target, "updatedAt": now})
		return err
	})
}

func (s *Service) Unread(ctx context.Context, user string) (int64, error) {
	if !uuid.Valid(user) {
		return 0, ErrUnauthorized
	}
	// Use one aggregate query so the read cursor and message inventory share a
	// snapshot, including threads whose last-read message was deleted.
	messageTime := database.TimestampExpression(s.query, `m."createdAt"`)
	anchorTime := database.TimestampExpression(s.query, `a."createdAt"`)
	rows, err := s.query.Query(ctx, `SELECT COUNT(*) FROM "threads" AS t WHERE t."creatorId" = $1 AND EXISTS (
		SELECT 1 FROM "thread_messages" AS m LEFT JOIN "thread_read_status" AS r ON r."threadId" = m."threadId" AND r."userId" = $1
		LEFT JOIN "thread_messages" AS a ON a."threadId" = m."threadId" AND a."id" = r."lastReadMessageId"
		WHERE m."threadId" = t."id" AND (a."id" IS NULL OR `+messageTime+` > `+anchorTime+` OR (`+messageTime+` = `+anchorTime+` AND m."id" > a."id"))
	)`, user)
	if err != nil {
		return 0, err
	}
	if len(rows.Values) != 1 || len(rows.Values[0]) != 1 {
		return 0, errors.New("thread: database omitted the unread count")
	}
	total, _ := rows.Values[0][0].(int64)
	return total, nil
}

func (s *Service) lock(ctx context.Context, user, id string, action func(context.Context, database.DataStore, Thread) error) error {
	if !uuid.Valid(user) {
		return ErrUnauthorized
	}
	if !uuid.Valid(id) {
		return ErrNotFound
	}
	return s.store.WithinTransaction(ctx, func(ctx context.Context, tx database.DataStore) error {
		locked, err := tx.UpdateMany(ctx, threads, ownerScope(user, id), database.Record{"id": id})
		if err := affected(locked, err); err != nil {
			return err
		}
		parent, err := ownedThread(ctx, tx, user, id)
		if err != nil {
			return err
		}
		return action(ctx, tx, parent)
	})
}

func ownedThread(ctx context.Context, store database.DataStore, user, id string) (Thread, error) {
	if !uuid.Valid(user) {
		return Thread{}, ErrUnauthorized
	}
	if !uuid.Valid(id) {
		return Thread{}, ErrNotFound
	}
	row, err := store.FindOne(ctx, threads, ownerScope(user, id))
	if err != nil {
		return Thread{}, err
	}
	if row == nil {
		return Thread{}, ErrNotFound
	}
	return fromThread(row), nil
}

func ownerScope(user, id string) []database.Condition {
	return []database.Condition{equal("creatorId", user), equal("id", id)}
}

func affected(result database.Mutation, err error) error {
	if err == nil && result.Affected != 1 {
		return ErrNotFound
	}
	return err
}

func page[T any](ctx context.Context, store database.DataStore, table string, where []database.Condition, order []database.Order,
	limit, offset int, decode func(database.Record) T) (Page[T], error) {
	rows, err := store.FindMany(ctx, table, database.FindOptions{Where: where, Order: order, Limit: &limit, Offset: offset})
	if err != nil {
		return Page[T]{}, err
	}
	total, err := store.Count(ctx, table, where)
	if err != nil {
		return Page[T]{}, err
	}
	result := Page[T]{Data: make([]T, 0, len(rows)), Total: total, Limit: limit, Offset: offset}
	for _, row := range rows {
		result.Data = append(result.Data, decode(row))
	}
	return result, nil
}

func pageLimits(limit, offset, fallback int) (int, int) {
	if limit == 0 {
		limit = fallback
	}
	return min(100, max(1, limit)), max(0, offset)
}

func after(now time.Time, previous string) time.Time {
	if recent, err := time.Parse(time.RFC3339Nano, previous); err == nil && now.Before(recent.Add(time.Millisecond)) {
		return recent.Add(time.Millisecond)
	}
	return now.UTC()
}

func timestamp(value any) time.Time {
	if instant, ok := value.(time.Time); ok {
		return instant
	}
	instant, _ := time.Parse(time.RFC3339Nano, text(value))
	return instant
}

func valid(value string, length int) bool {
	return strings.TrimSpace(value) != "" && fits(value, length)
}

func validReference(value string) bool {
	return value != "" && fits(value, maxReferenceLength)
}

func fits(value string, maximum int) bool {
	return utf8.RuneCountInString(value) <= maximum && !strings.ContainsRune(value, 0)
}

func fromThread(row database.Record) Thread {
	return Thread{ID: resourcewire.ID(row["id"]), Title: text(row["title"]), CreatorID: resourcewire.ID(row["creatorId"]),
		ResourceType: resourcewire.OptionalString(row["resourceType"]), ResourceID: resourcewire.OptionalString(row["resourceId"]),
		Closed: resourcewire.Bool(row["closed"]), CreatedAt: resourcewire.Time(row["createdAt"]), UpdatedAt: resourcewire.Time(row["updatedAt"])}
}

func fromMessage(row database.Record) Message {
	return Message{ID: resourcewire.ID(row["id"]), ThreadID: resourcewire.ID(row["threadId"]), UserID: resourcewire.ID(row["userId"]),
		Body: text(row["body"]), EditedAt: resourcewire.OptionalTime(row["editedAt"]), CreatedAt: resourcewire.Time(row["createdAt"]), UpdatedAt: resourcewire.Time(row["updatedAt"])}
}

func equal(field string, value any) database.Condition {
	return database.Condition{Field: field, Operator: database.Equal, Value: value}
}
func text(value any) string { str, _ := value.(string); return str }
