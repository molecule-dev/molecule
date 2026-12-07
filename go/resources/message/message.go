package message

import (
	"context"
	"errors"
	"mime"
	"net/url"
	"slices"
	"strings"
	"time"
	"unicode/utf16"

	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/core/realtime"
	"github.com/molecule-dev/molecule/go/internal/resourcewire"
	"github.com/molecule-dev/molecule/go/internal/uuid"
)

const threads = "message_threads"
const messages = "messages"
const maxUnread = 2147483647

var messageColumns = []string{"id", "threadId", "senderId", "body", "attachments", "createdAt", "editedAt", "deletedAt"}

type Service struct {
	store     database.TransactionalDataStore
	query     database.Executor
	publisher realtime.Publisher
	clock     func() time.Time
}

func New(store database.TransactionalDataStore, query database.Executor, publisher realtime.Publisher, clock func() time.Time) *Service {
	if clock == nil {
		clock = time.Now
	}
	return &Service{store: store, query: query, publisher: publisher, clock: clock}
}

func CanonicalParticipants(a, b string) (string, string, error) {
	if !uuid.Valid(a) || !uuid.Valid(b) {
		return "", "", ErrInput
	}
	a, b = strings.ToLower(a), strings.ToLower(b)
	if a == b {
		return "", "", ErrSelf
	}
	if a > b {
		return b, a, nil
	}
	return a, b, nil
}

func (s *Service) GetOrCreateThread(ctx context.Context, actor, recipient string) (Thread, error) {
	if !uuid.Valid(actor) {
		return Thread{}, ErrUnauthorized
	}
	a, b, err := CanonicalParticipants(actor, recipient)
	if err != nil {
		return Thread{}, err
	}
	where := []database.Condition{equal("participantAId", a), equal("participantBId", b)}
	for range 3 {
		var result Thread
		err = s.store.WithinTransaction(ctx, func(ctx context.Context, tx database.DataStore) error {
			// Acquire participant locks in canonical order so both sides can create
			// the same conversation concurrently without a deadlock or duplicate row.
			for _, user := range []string{a, b} {
				found, err := resourcewire.LockOwner(ctx, tx, user)
				if err != nil {
					return err
				}
				if !found {
					return ErrThread
				}
			}
			row, err := tx.FindOne(ctx, threads, where)
			if err != nil {
				return err
			}
			if row == nil {
				now := s.clock().UTC()
				created, err := tx.Create(ctx, threads, database.Record{"id": uuid.New(), "participantAId": a, "participantBId": b,
					"unreadCountA": 0, "unreadCountB": 0, "createdAt": now, "updatedAt": now})
				if err != nil {
					return err
				}
				row = created.Data
			}
			result = fromThread(row)
			return nil
		})
		var unique *database.UniqueViolation
		if !errors.As(err, &unique) {
			return result, err
		}
	}
	return Thread{}, errors.New("message: concurrent conversation creation remained unresolved")
}

func (s *Service) Read(ctx context.Context, actor, id string) (Thread, error) {
	return participantThread(ctx, s.store, actor, id)
}

func (s *Service) ListThreads(ctx context.Context, actor string, limit, offset int) (ThreadPage, error) {
	if !uuid.Valid(actor) {
		return ThreadPage{}, ErrUnauthorized
	}
	limit, offset = pageLimit(limit), max(0, min(100_000, offset))
	window := limit + offset
	order := []database.Order{{Field: "lastMessageAt", Descending: true, Chronological: true, NullsLast: true}, {Field: "id", Descending: true}}
	result := ThreadPage{Data: []Thread{}, Limit: limit, Offset: offset}
	err := s.store.WithinTransaction(ctx, func(ctx context.Context, tx database.DataStore) error {
		var all []Thread
		for _, field := range []string{"participantAId", "participantBId"} {
			rows, err := tx.FindMany(ctx, threads, database.FindOptions{Where: []database.Condition{equal(field, actor)}, Order: order, Limit: &window})
			if err != nil {
				return err
			}
			for _, row := range rows {
				all = append(all, fromThread(row))
			}
		}
		slices.SortFunc(all, func(a, b Thread) int {
			if delta := strings.Compare(value(b.LastMessageAt), value(a.LastMessageAt)); delta != 0 {
				return delta
			}
			return strings.Compare(b.ID, a.ID)
		})
		if offset < len(all) {
			result.Data = all[offset:min(offset+limit, len(all))]
		}
		return nil
	})
	return result, err
}

func (s *Service) ListMessages(ctx context.Context, actor, id string, limit int, before *time.Time) (MessagePage, error) {
	limit = pageLimit(limit)
	result := MessagePage{Data: []Message{}, Limit: limit}
	err := s.store.WithinTransaction(ctx, func(ctx context.Context, tx database.DataStore) error {
		if _, err := participantThread(ctx, tx, actor, id); err != nil {
			return err
		}
		where := []database.Condition{equal("threadId", id)}
		if before != nil {
			where = append(where, database.Condition{Field: "createdAt", Operator: database.Less, Value: before.UTC(), Chronological: true})
		}
		rows, err := tx.FindMany(ctx, messages, database.FindOptions{Where: where, Limit: &limit, Select: messageColumns, AsText: []string{"attachments"},
			Order: []database.Order{{Field: "createdAt", Descending: true, Chronological: true}, {Field: "id", Descending: true}}})
		if err != nil {
			return err
		}
		for _, row := range rows {
			entry, err := fromMessage(row)
			if err != nil {
				return err
			}
			result.Data = append(result.Data, entry)
		}
		return nil
	})
	return result, err
}

func (s *Service) Send(ctx context.Context, actor, id, body string, attachments []Attachment) (Message, error) {
	if !validBody(body) || !validAttachments(attachments) {
		return Message{}, ErrInput
	}
	if attachments == nil {
		attachments = []Attachment{}
	}
	encoded, err := resourcewire.JSONText(attachments, false)
	if err != nil {
		return Message{}, err
	}
	var result Message
	err = s.lock(ctx, actor, id, func(ctx context.Context, tx database.DataStore, parent Thread) error {
		field, unread := "unreadCountA", parent.UnreadA
		if actor == parent.ParticipantA {
			field, unread = "unreadCountB", parent.UnreadB
		}
		if unread >= maxUnread {
			return errors.New("message: unread counter is saturated")
		}
		now := s.clock().UTC().Truncate(time.Millisecond)
		if last, err := time.Parse(time.RFC3339Nano, value(parent.LastMessageAt)); err == nil && !now.After(last) {
			now = last.Add(time.Millisecond)
		}
		idMessage := uuid.New()
		if _, err := tx.Create(ctx, messages, database.Record{"id": idMessage, "threadId": id, "senderId": actor, "body": body,
			"attachments": encoded, "createdAt": now}); err != nil {
			return err
		}
		if _, err := tx.UpdateByID(ctx, threads, id, database.Record{"lastMessageAt": now, "updatedAt": now, field: unread + 1}); err != nil {
			return err
		}
		result = Message{ID: idMessage, ThreadID: id, SenderID: actor, Body: body, Attachments: slices.Clone(attachments), CreatedAt: resourcewire.Time(now)}
		return nil
	})
	if err == nil {
		s.broadcast(ctx, id, SentEvent, result)
	}
	return result, err
}

func (s *Service) MarkRead(ctx context.Context, actor, id string) error {
	now := s.clock().UTC()
	err := s.lock(ctx, actor, id, func(ctx context.Context, tx database.DataStore, parent Thread) error {
		field := "unreadCountB"
		if actor == parent.ParticipantA {
			field = "unreadCountA"
		}
		_, err := tx.UpdateByID(ctx, threads, id, database.Record{field: 0, "updatedAt": now})
		return err
	})
	if err == nil {
		s.broadcast(ctx, id, ReadEvent, ReadNotice{ThreadID: id, ReaderID: actor, ReadAt: resourcewire.Time(now)})
	}
	return err
}

func (s *Service) Edit(ctx context.Context, actor, id, body string) (Message, error) {
	if !validBody(body) {
		return Message{}, ErrInput
	}
	return s.mutate(ctx, actor, id, database.Record{"body": body, "editedAt": s.clock().UTC()})
}

func (s *Service) Delete(ctx context.Context, actor, id string) error {
	_, err := s.mutate(ctx, actor, id, database.Record{"body": "", "attachments": "[]", "deletedAt": s.clock().UTC()})
	return err
}

func (s *Service) mutate(ctx context.Context, actor, id string, values database.Record) (Message, error) {
	if !uuid.Valid(actor) {
		return Message{}, ErrUnauthorized
	}
	if !uuid.Valid(id) {
		return Message{}, ErrMessage
	}
	var result Message
	err := s.store.WithinTransaction(ctx, func(ctx context.Context, tx database.DataStore) error {
		where := []database.Condition{equal("id", id), equal("senderId", actor), {Field: "deletedAt", Operator: database.IsNull}}
		changed, err := tx.UpdateMany(ctx, messages, where, values)
		if err != nil {
			return err
		}
		if changed.Affected != 1 {
			return ErrMessage
		}
		limit := 1
		rows, err := tx.FindMany(ctx, messages, database.FindOptions{Where: []database.Condition{equal("id", id)}, Limit: &limit,
			Select: messageColumns, AsText: []string{"attachments"}})
		if err != nil {
			return err
		}
		if len(rows) == 0 {
			return ErrMessage
		}
		result, err = fromMessage(rows[0])
		if err == nil {
			if _, parentErr := participantThread(ctx, tx, actor, result.ThreadID); parentErr != nil {
				return ErrMessage
			}
		}
		return err
	})
	return result, err
}

func (s *Service) Unread(ctx context.Context, actor string) (int64, error) {
	if !uuid.Valid(actor) {
		return 0, ErrUnauthorized
	}
	result, err := s.query.Query(ctx, `SELECT COALESCE(SUM(CASE WHEN "participantAId" = $1 THEN "unreadCountA" ELSE "unreadCountB" END), 0)
		FROM "message_threads" WHERE "participantAId" = $1 OR "participantBId" = $1`, actor)
	if err != nil {
		return 0, err
	}
	if len(result.Values) != 1 || len(result.Values[0]) != 1 {
		return 0, errors.New("message: database omitted unread count")
	}
	return whole(result.Values[0][0]), nil
}

func (s *Service) lock(ctx context.Context, actor, id string, action func(context.Context, database.DataStore, Thread) error) error {
	return s.store.WithinTransaction(ctx, func(ctx context.Context, tx database.DataStore) error {
		if _, err := participantThread(ctx, tx, actor, id); err != nil {
			return err
		}
		lock, err := tx.UpdateMany(ctx, threads, []database.Condition{equal("id", id)}, database.Record{"id": id})
		if err != nil {
			return err
		}
		if lock.Affected != 1 {
			return ErrThread
		}
		parent, err := participantThread(ctx, tx, actor, id)
		if err != nil {
			return err
		}
		return action(ctx, tx, parent)
	})
}

func participantThread(ctx context.Context, store database.DataStore, actor, id string) (Thread, error) {
	if !uuid.Valid(actor) {
		return Thread{}, ErrUnauthorized
	}
	if !uuid.Valid(id) {
		return Thread{}, ErrThread
	}
	row, err := store.FindByID(ctx, threads, id)
	if err != nil {
		return Thread{}, err
	}
	if row == nil {
		return Thread{}, ErrThread
	}
	out := fromThread(row)
	if out.ParticipantA != actor && out.ParticipantB != actor {
		return Thread{}, ErrParticipant
	}
	return out, nil
}

func (s *Service) broadcast(ctx context.Context, threadID, event string, payload any) {
	if s.publisher == nil {
		return
	}
	call, cancel := context.WithTimeout(context.WithoutCancel(ctx), time.Second)
	defer cancel()
	_ = s.publisher.Broadcast(call, Room(threadID), event, payload)
}

func validBody(body string) bool {
	return strings.TrimSpace(body) != "" && len(utf16.Encode([]rune(body))) <= 10_000
}

func validAttachments(attachments []Attachment) bool {
	if len(attachments) > 20 {
		return false
	}
	for _, attachment := range attachments {
		if len(attachment.URL) > 2048 || len(attachment.MIME) > 255 {
			return false
		}
		u, err := url.Parse(attachment.URL)
		if err != nil || u.Hostname() == "" || u.User != nil || u.Scheme != "http" && u.Scheme != "https" {
			return false
		}
		if _, _, err := mime.ParseMediaType(attachment.MIME); err != nil {
			return false
		}
	}
	return true
}

func fromThread(row database.Record) Thread {
	return Thread{ID: resourcewire.ID(row["id"]), ParticipantA: resourcewire.ID(row["participantAId"]), ParticipantB: resourcewire.ID(row["participantBId"]),
		LastMessageAt: resourcewire.OptionalTime(row["lastMessageAt"]), UnreadA: whole(row["unreadCountA"]), UnreadB: whole(row["unreadCountB"]),
		CreatedAt: resourcewire.Time(row["createdAt"]), UpdatedAt: resourcewire.Time(row["updatedAt"])}
}

func fromMessage(row database.Record) (Message, error) {
	entry := Message{ID: resourcewire.ID(row["id"]), ThreadID: resourcewire.ID(row["threadId"]), SenderID: resourcewire.ID(row["senderId"]),
		Attachments: []Attachment{}, CreatedAt: resourcewire.Time(row["createdAt"]), EditedAt: resourcewire.OptionalTime(row["editedAt"]),
		DeletedAt: resourcewire.OptionalTime(row["deletedAt"])}
	if entry.DeletedAt != nil {
		return entry, nil
	}
	entry.Body, _ = row["body"].(string)
	details, err := resourcewire.DecodeJSON[[]Attachment](row["attachments"])
	if details != nil && validAttachments(details) {
		entry.Attachments = details
	}
	return entry, err
}

func pageLimit(limit int) int {
	if limit <= 0 {
		return 50
	}
	return min(200, limit)
}

func whole(value any) int64 {
	switch number := value.(type) {
	case int64:
		return number
	case int32:
		return int64(number)
	default:
		return 0
	}
}

func value(item *string) string {
	if item == nil {
		return ""
	}
	return *item
}

func equal(field, value string) database.Condition {
	return database.Condition{Field: field, Operator: database.Equal, Value: value}
}
