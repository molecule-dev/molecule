package forumthread

import (
	"context"
	"errors"

	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/internal/resourcewire"
	"github.com/molecule-dev/molecule/go/internal/uuid"
)

func (s *Service) Replies(ctx context.Context, threadID string) ([]Reply, error) {
	var out []Reply
	err := s.store.WithinTransaction(ctx, func(ctx context.Context, tx database.DataStore) error {
		if _, err := find(ctx, tx, threads, threadID); err != nil {
			return err
		}
		rows, err := tx.FindMany(ctx, replies, database.FindOptions{Where: []database.Condition{equal("thread_id", threadID)},
			Order: []database.Order{{Field: "created_at", Chronological: true}, {Field: "id"}}})
		if err != nil {
			return err
		}
		out = make([]Reply, 0, len(rows))
		for _, row := range rows {
			out = append(out, decodeReply(row))
		}
		return nil
	})
	return out, err
}

func (s *Service) Reply(ctx context.Context, user, threadID string, input NewReply) (Reply, error) {
	if !uuid.Valid(user) {
		return Reply{}, ErrUnauthorized
	}
	if !valid(input.Body, 20_000) || input.ParentID != nil && !uuid.Valid(*input.ParentID) {
		return Reply{}, ErrInput
	}
	var out Reply
	err := s.lock(ctx, threads, threadID, func(ctx context.Context, tx database.DataStore, row database.Record) error {
		parent := decodeThread(row)
		if parent.Status == Locked || parent.Status == Archived {
			return ErrUnavailable
		}
		if input.ParentID != nil {
			ancestor, err := tx.FindOne(ctx, replies, []database.Condition{equal("id", *input.ParentID), equal("thread_id", threadID)})
			if err != nil {
				return err
			}
			if ancestor == nil {
				return ErrUnavailable
			}
		}
		if parent.ReplyCount >= maxCount {
			return ErrUnavailable
		}
		now := s.clock().UTC()
		created, err := tx.Create(ctx, replies, database.Record{"id": uuid.New(), "thread_id": threadID, "parent_reply_id": input.ParentID,
			"author_id": user, "body": input.Body, "vote_score": 0, "is_deleted": false, "created_at": now, "updated_at": now})
		if err != nil {
			return err
		}
		if _, err := tx.UpdateByID(ctx, threads, threadID, database.Record{"reply_count": parent.ReplyCount + 1, "last_activity_at": now}); err != nil {
			return err
		}
		out = decodeReply(created.Data)
		return nil
	})
	if errors.Is(err, ErrNotFound) {
		err = ErrUnavailable
	}
	return out, err
}

func (s *Service) DeleteReply(ctx context.Context, user, id string) error {
	if !uuid.Valid(user) {
		return ErrUnauthorized
	}
	isModerator := s.moderator(ctx, user)
	return s.withReply(ctx, id, func(ctx context.Context, tx database.DataStore, row database.Record) error {
		reply := decodeReply(row)
		if reply.AuthorID != user && !isModerator {
			return ErrNotFound
		}
		if reply.Deleted {
			return nil
		}
		_, err := tx.UpdateByID(ctx, replies, id, database.Record{"body": "[deleted]", "is_deleted": true, "updated_at": s.clock().UTC()})
		return err
	})
}

func (s *Service) CastVote(ctx context.Context, user string, target Target, id string, value int64) (Vote, error) {
	if !uuid.Valid(user) {
		return Vote{}, ErrUnauthorized
	}
	if target != ThreadVote && target != ReplyVote || value != 1 && value != -1 {
		return Vote{}, ErrInput
	}
	var out Vote
	vote := func(ctx context.Context, tx database.DataStore, row database.Record) error {
		if target == ReplyVote && resourcewire.Bool(row["is_deleted"]) {
			return ErrNotFound
		}
		out.Score = count(row["vote_score"])
		where := []database.Condition{equal("user_id", user), equal("target_type", string(target)), equal("target_id", id)}
		prior, err := tx.FindOne(ctx, votes, where)
		if err != nil {
			return err
		}
		delta := value - count(prior["value"])
		if delta == 0 {
			return nil
		}
		out.Score += delta
		if out.Score > maxCount || out.Score < -maxCount-1 {
			return ErrInput
		}
		if prior == nil {
			_, err = tx.Create(ctx, votes, database.Record{"id": uuid.New(), "user_id": user, "target_type": string(target),
				"target_id": id, "value": value, "created_at": s.clock().UTC()})
		} else {
			_, err = tx.UpdateByID(ctx, votes, resourcewire.ID(prior["id"]), database.Record{"value": value})
		}
		if err != nil {
			return err
		}
		table := threads
		if target == ReplyVote {
			table = replies
		}
		_, err = tx.UpdateByID(ctx, table, id, database.Record{"vote_score": out.Score})
		return err
	}
	if target == ReplyVote {
		err := s.withReply(ctx, id, vote)
		return out, err
	}
	err := s.lock(ctx, threads, id, vote)
	return out, err
}

func (s *Service) withReply(ctx context.Context, id string, action func(context.Context, database.DataStore, database.Record) error) error {
	row, err := find(ctx, s.store, replies, id)
	if err != nil {
		return err
	}
	parent := resourcewire.ID(row["thread_id"])
	return s.lock(ctx, threads, parent, func(ctx context.Context, tx database.DataStore, _ database.Record) error {
		row, err := locked(ctx, tx, replies, id)
		if err != nil {
			return err
		}
		if resourcewire.ID(row["thread_id"]) != parent {
			return ErrNotFound
		}
		return action(ctx, tx, row)
	})
}

func decodeReply(row database.Record) Reply {
	return Reply{ID: resourcewire.ID(row["id"]), ThreadID: resourcewire.ID(row["thread_id"]), ParentID: resourcewire.OptionalID(row["parent_reply_id"]),
		AuthorID: resourcewire.ID(row["author_id"]), Body: text(row["body"]), VoteScore: count(row["vote_score"]), Deleted: resourcewire.Bool(row["is_deleted"]),
		CreatedAt: resourcewire.Time(row["created_at"]), UpdatedAt: resourcewire.Time(row["updated_at"])}
}
