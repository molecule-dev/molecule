package message

import (
	"context"
	"errors"
	"math"
	"net/url"
	"slices"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/core/realtime"
	"github.com/molecule-dev/molecule/go/internal/resourcewire"
	"github.com/molecule-dev/molecule/go/internal/uuid"
	"github.com/molecule-dev/molecule/go/utilities/validation"
)

const threads = "message_threads"
const messages = "messages"
const maxUnread = 2147483647
const maxPageSize = 200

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
	a, b = storedID(a), storedID(b)
	if a == "" || b == "" {
		return "", "", ErrInput
	}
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

// ProtectRooms authorizes realtime access using the same participant check as HTTP.
func (s *Service) ProtectRooms(rooms *realtime.Service) error {
	return rooms.OnRoomJoinRequest(roomPrefix, func(ctx context.Context, request realtime.JoinRequest) (bool, error) {
		id := strings.TrimPrefix(request.Room, roomPrefix)
		thread, err := s.Read(ctx, request.Subject, id)
		return err == nil && Room(thread.ID) == request.Room, err
	})
}

func (s *Service) ListThreads(ctx context.Context, actor string, limit, offset int) (ThreadPage, error) {
	if !uuid.Valid(actor) {
		return ThreadPage{}, ErrUnauthorized
	}
	actor = strings.ToLower(actor)
	limit, offset = pageLimit(limit), max(0, min(maxUnread, offset))
	result := ThreadPage{Data: []Thread{}, Limit: limit, Offset: offset}
	activity := database.TimestampExpression(s.query, `"lastMessageAt"`)
	rows, err := s.query.Query(ctx, `SELECT "id", "participantAId", "participantBId", "lastMessageAt", "unreadCountA", "unreadCountB", "createdAt", "updatedAt"
		FROM "message_threads" WHERE "participantAId" = $1 OR "participantBId" = $1
		ORDER BY `+activity+` DESC NULLS LAST, "id" DESC LIMIT $2 OFFSET $3`, actor, min(maxPageSize, limit), offset)
	if err != nil {
		return ThreadPage{}, err
	}
	for _, values := range rows.Values {
		if len(values) != len(rows.Fields) {
			return ThreadPage{}, errors.New("message: database omitted thread columns")
		}
		row := make(database.Record, len(values))
		for i, value := range values {
			row[rows.Fields[i].Name] = value
		}
		result.Data = append(result.Data, fromThread(row))
	}
	return result, nil
}

func (s *Service) ListMessages(ctx context.Context, actor, id string, limit int, before *time.Time) (MessagePage, error) {
	limit = pageLimit(limit)
	result := MessagePage{Data: []Message{}, Limit: limit}
	rowLimit := min(maxPageSize, limit)
	err := s.store.WithinTransaction(ctx, func(ctx context.Context, tx database.DataStore) error {
		thread, err := participantThread(ctx, tx, actor, id)
		if err != nil {
			return err
		}
		where := []database.Condition{equal("threadId", thread.ID)}
		if before != nil {
			where = append(where, database.Condition{Field: "createdAt", Operator: database.Less, Value: before.UTC(), Chronological: true})
		}
		rows, err := tx.FindMany(ctx, messages, database.FindOptions{Where: where, Limit: &rowLimit, Select: messageColumns, AsText: []string{"attachments"},
			Order: []database.Order{{Field: "createdAt", Descending: true, Chronological: true}, {Field: "id", Descending: true}}})
		if err != nil {
			return err
		}
		for _, row := range rows {
			result.Data = append(result.Data, fromMessage(row))
		}
		return nil
	})
	return result, err
}

// CountMessages counts a participant's conversation, including deleted messages.
func (s *Service) CountMessages(ctx context.Context, actor, id string) (int64, error) {
	var count int64
	err := s.store.WithinTransaction(ctx, func(ctx context.Context, tx database.DataStore) error {
		thread, err := participantThread(ctx, tx, actor, id)
		if err != nil {
			return err
		}
		count, err = tx.Count(ctx, messages, []database.Condition{equal("threadId", thread.ID)})
		return err
	})
	return count, err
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
		actor := strings.ToLower(actor)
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
		if _, err := tx.Create(ctx, messages, database.Record{"id": idMessage, "threadId": parent.ID, "senderId": actor, "body": body,
			"attachments": encoded, "createdAt": now}); err != nil {
			return err
		}
		if _, err := tx.UpdateByID(ctx, threads, parent.ID, database.Record{"lastMessageAt": now, "updatedAt": now, field: unread + 1}); err != nil {
			return err
		}
		result = Message{ID: idMessage, ThreadID: parent.ID, SenderID: actor, Body: body, Attachments: slices.Clone(attachments), CreatedAt: resourcewire.Time(now)}
		return nil
	})
	if err == nil {
		s.broadcast(ctx, result.ThreadID, SentEvent, result)
	}
	return result, err
}

func (s *Service) MarkRead(ctx context.Context, actor, id string) error {
	now := s.clock().UTC()
	var notice ReadNotice
	err := s.lock(ctx, actor, id, func(ctx context.Context, tx database.DataStore, parent Thread) error {
		actor := strings.ToLower(actor)
		field := "unreadCountB"
		if actor == parent.ParticipantA {
			field = "unreadCountA"
		}
		notice = ReadNotice{ThreadID: parent.ID, ReaderID: actor, ReadAt: resourcewire.Time(now)}
		_, err := tx.UpdateByID(ctx, threads, parent.ID, database.Record{field: 0, "updatedAt": now})
		return err
	})
	if err == nil {
		s.broadcast(ctx, notice.ThreadID, ReadEvent, notice)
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
	actor = strings.ToLower(actor)
	id = storedID(id)
	if id == "" {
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
		result = fromMessage(rows[0])
		if _, err := participantThread(ctx, tx, actor, result.ThreadID); err != nil {
			return ErrMessage
		}
		return nil
	})
	return result, err
}

func (s *Service) Unread(ctx context.Context, actor string) (int64, error) {
	if !uuid.Valid(actor) {
		return 0, ErrUnauthorized
	}
	actor = strings.ToLower(actor)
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
		thread, err := participantThread(ctx, tx, actor, id)
		if err != nil {
			return err
		}
		lock, err := tx.UpdateMany(ctx, threads, []database.Condition{equal("id", thread.ID)}, database.Record{"id": thread.ID})
		if err != nil {
			return err
		}
		if lock.Affected != 1 {
			return ErrThread
		}
		parent, err := participantThread(ctx, tx, actor, thread.ID)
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
	actor = strings.ToLower(actor)
	id = storedID(id)
	if id == "" {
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
	return strings.TrimFunc(body, validation.JavaScriptWhitespace) != "" && utf8.RuneCountInString(body) <= 10_000
}

// storedID returns the UUID text used by the SQL store for accepted ID spellings.
func storedID(id string) string {
	if raw, found := strings.CutPrefix(id, "urn:uuid:"); found {
		id = raw
	} else {
		id = strings.TrimPrefix(id, "uuid:")
	}
	id = strings.TrimRight(strings.TrimLeft(id, "{"), "}")
	id = strings.ToLower(strings.ReplaceAll(id, "-", ""))
	if len(id) != 32 {
		return ""
	}
	canonical := id[:8] + "-" + id[8:12] + "-" + id[12:16] + "-" + id[16:20] + "-" + id[20:]
	if !uuid.Valid(canonical) {
		return ""
	}
	return canonical
}

func validAttachments(attachments []Attachment) bool {
	if len(attachments) > 20 {
		return false
	}
	for _, attachment := range attachments {
		if !validAttachmentURL(attachment.URL) || utf8.RuneCountInString(attachment.URL) > 2048 || attachment.MIME == "" || utf8.RuneCountInString(attachment.MIME) > 255 {
			return false
		}
	}
	return true
}

func validAttachmentURL(raw string) bool {
	u, err := url.Parse(raw)
	return err == nil && u.Hostname() != "" && u.User == nil && (u.Scheme == "http" || u.Scheme == "https")
}

func fromThread(row database.Record) Thread {
	return Thread{ID: resourcewire.ID(row["id"]), ParticipantA: resourcewire.ID(row["participantAId"]), ParticipantB: resourcewire.ID(row["participantBId"]),
		LastMessageAt: resourcewire.OptionalTime(row["lastMessageAt"]), UnreadA: whole(row["unreadCountA"]), UnreadB: whole(row["unreadCountB"]),
		CreatedAt: resourcewire.Time(row["createdAt"]), UpdatedAt: resourcewire.Time(row["updatedAt"])}
}

func fromMessage(row database.Record) Message {
	entry := Message{ID: resourcewire.ID(row["id"]), ThreadID: resourcewire.ID(row["threadId"]), SenderID: resourcewire.ID(row["senderId"]),
		Attachments: []Attachment{}, CreatedAt: resourcewire.Time(row["createdAt"]), EditedAt: resourcewire.OptionalTime(row["editedAt"]),
		DeletedAt: resourcewire.OptionalTime(row["deletedAt"])}
	if entry.DeletedAt != nil {
		return entry
	}
	entry.Body, _ = row["body"].(string)
	details, err := resourcewire.DecodeJSON[[]Attachment](row["attachments"])
	if err == nil && details != nil && validAttachments(details) {
		entry.Attachments = details
	}
	return entry
}

func pageLimit(limit int) int {
	if limit <= 0 {
		return 50
	}
	return min(500, limit)
}

func whole(value any) int64 {
	switch number := value.(type) {
	case int64:
		return number
	case int32:
		return int64(number)
	case int:
		return int64(number)
	case uint64:
		if number <= math.MaxInt64 {
			return int64(number)
		}
		return 0
	case uint32:
		return int64(number)
	case uint:
		return int64(number)
	case float64:
		return int64(number)
	case string:
		if parsed, err := strconv.ParseInt(number, 10, 64); err == nil {
			return parsed
		}
		return 0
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
