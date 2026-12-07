package file

import (
	"context"
	"crypto/rand"
	"errors"
	"math"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/core/paracrine"
)

var messageID = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9-]{0,127}$`)

const messageColumns = "id, sender, recipient, subject, body, sent_at, thread_id"

func iso(now time.Time) string { return now.UTC().Format("2006-01-02T15:04:05.000Z") }

func lowerBound(since time.Time) int64 {
	if since.IsZero() {
		return math.MinInt64
	}
	return since.UnixMilli()
}

func optional(text *string) any {
	if text == nil {
		return nil
	}
	return *text
}

func messageFrom(row []any) (paracrine.Message, error) {
	id, idOK := row[0].(string)
	sender, senderOK := row[1].(string)
	recipient, recipientOK := row[2].(string)
	body, bodyOK := row[4].(string)
	sentAt, sentOK := row[5].(string)
	if !idOK || !senderOK || !recipientOK || !bodyOK || !sentOK {
		return paracrine.Message{}, errors.New("paracrine: invalid stored message")
	}
	message := paracrine.Message{
		ID: id, SentAt: sentAt,
		SendInput: paracrine.SendInput{
			From: paracrine.AgentID(sender), To: paracrine.AgentID(recipient), Body: body,
		},
	}
	if subject, ok := row[3].(string); ok {
		message.Subject = &subject
	}
	if thread, ok := row[6].(string); ok {
		message.ThreadID = &thread
	}
	return message, nil
}

func insertMessage(ctx context.Context, tx database.Transaction, message paracrine.Message, sentMS int64) error {
	_, err := tx.Exec(ctx, `
		INSERT INTO messages (id, sender, recipient, subject, body, sent_at, sent_ms, thread_id)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?)`, message.ID, string(message.From), string(message.To), optional(message.Subject),
		message.Body, message.SentAt, sentMS, optional(message.ThreadID))
	return err
}

func createDeliveries(ctx context.Context, tx database.Transaction, id string, recipient paracrine.AgentID, sentMS int64) error {
	if recipient == paracrine.Broadcast {
		_, err := tx.Exec(ctx, `
			INSERT INTO deliveries (message_id, recipient, state, sent_ms, selection_group)
			SELECT ?, id, 'pending', ?, 1 FROM recipients`, id, sentMS)
		return err
	}
	_, err := tx.Exec(ctx, `
		INSERT INTO deliveries (message_id, recipient, state, sent_ms, selection_group)
		VALUES (?, ?, 'pending', ?, 0)`, id, string(recipient), sentMS)
	return err
}

func register(ctx context.Context, tx database.Transaction, recipient paracrine.AgentID, date time.Time) error {
	id := string(recipient)
	inserted, err := tx.Exec(ctx, "INSERT OR IGNORE INTO recipients (id, registered_at) VALUES (?, ?)", id, iso(date))
	if err != nil || inserted == 0 {
		return err
	}
	if _, err := tx.Exec(ctx, `
		INSERT OR IGNORE INTO deliveries (message_id, recipient, state, sent_ms, selection_group)
		SELECT id, ?, 'pending', sent_ms, 1 FROM messages WHERE recipient = '*'`, id); err != nil {
		return err
	}
	_, err = tx.Exec(ctx, `
		UPDATE deliveries SET state = 'acknowledged', claim_token = NULL, claimed_at = NULL
		WHERE recipient = ? AND state = 'pending' AND EXISTS (
			SELECT 1 FROM receipts r WHERE r.message_id = deliveries.message_id AND r.recipient = deliveries.recipient
		)`, id)
	return err
}

func (s *Store) Send(ctx context.Context, input paracrine.SendInput) (paracrine.Message, error) {
	if !paracrine.ValidAgentID(input.From) || input.To != paracrine.Broadcast && !paracrine.ValidAgentID(input.To) {
		return paracrine.Message{}, errors.New("paracrine: invalid sender or recipient")
	}
	var message paracrine.Message
	err := s.pool.WithinTransaction(ctx, func(ctx context.Context, tx database.Transaction) error {
		now := s.now()
		sentMS := now.UnixMilli()
		rows, err := tx.Query(ctx, "SELECT COALESCE(MAX(rowid), 0) + 1 FROM messages")
		if err != nil {
			return err
		}
		next, ok := rows.Values[0][0].(int64)
		if !ok || next < 1 {
			return errors.New("paracrine: invalid message sequence")
		}
		sequence := strconv.FormatInt(next, 36)
		if len(sequence) > 13 {
			return errors.New("paracrine: message sequence exhausted")
		}
		id := strconv.FormatInt(sentMS, 36) + "-" + strings.Repeat("0", 13-len(sequence)) + sequence + "-" + rand.Text()
		if !messageID.MatchString(id) {
			return errors.New("paracrine: clock returned an unsupported timestamp")
		}
		message = paracrine.Message{ID: id, SentAt: iso(now), SendInput: input}
		if err := insertMessage(ctx, tx, message, sentMS); err != nil {
			return err
		}
		return createDeliveries(ctx, tx, id, input.To, sentMS)
	})
	if err != nil {
		return paracrine.Message{}, err
	}
	return message, nil
}

func (s *Store) Receive(ctx context.Context, query paracrine.Query) ([]paracrine.Message, error) {
	if !paracrine.ValidAgentID(query.For) {
		return nil, errors.New("paracrine: invalid mailbox")
	}
	result := []paracrine.Message{}
	err := s.pool.WithinTransaction(ctx, func(ctx context.Context, tx database.Transaction) error {
		if err := register(ctx, tx, query.For, s.now()); err != nil {
			return err
		}
		rows, err := tx.Query(ctx, `SELECT `+messageColumns+` FROM messages
			WHERE recipient IN (?, '*') AND sent_ms >= ?
			  AND NOT (? AND EXISTS (SELECT 1 FROM receipts r WHERE r.message_id = messages.id AND r.kind = 'read' AND r.recipient = ?))
			ORDER BY sent_ms, id`, string(query.For), lowerBound(query.Since), query.UnreadOnly, string(query.For))
		if err != nil {
			return err
		}
		for _, row := range rows.Values {
			message, err := messageFrom(row)
			if err != nil {
				return err
			}
			if query.SubjectPrefix == "" || message.Subject != nil && strings.HasPrefix(*message.Subject, query.SubjectPrefix) {
				result = append(result, message)
			}
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	return result, nil
}

func (s *Store) Ack(ctx context.Context, id string, by paracrine.AgentID) error {
	if !messageID.MatchString(id) || !paracrine.ValidAgentID(by) {
		return errors.New("paracrine: invalid message id or reader")
	}
	return s.pool.WithinTransaction(ctx, func(ctx context.Context, tx database.Transaction) error {
		_, err := tx.Exec(ctx, `INSERT OR IGNORE INTO receipts (message_id, kind, recipient, at, legacy)
			VALUES (?, 'read', ?, ?, 0)`, id, string(by), iso(s.now()))
		if err != nil {
			return err
		}
		_, err = tx.Exec(ctx, `UPDATE deliveries SET state = 'acknowledged', claim_token = NULL, claimed_at = NULL
			WHERE message_id = ? AND recipient = ?`, id, string(by))
		return err
	})
}

func (s *Store) Reads(ctx context.Context, id string) ([]paracrine.Read, error) {
	if !messageID.MatchString(id) {
		return nil, errors.New("paracrine: invalid message id")
	}
	rows, err := s.pool.Query(ctx, "SELECT kind, recipient, at FROM receipts WHERE message_id = ? ORDER BY recipient, kind", id)
	if err != nil {
		return nil, err
	}
	result := make([]paracrine.Read, 0, len(rows.Values))
	for _, row := range rows.Values {
		by, byOK := row[1].(string)
		at, atOK := row[2].(string)
		if !byOK || !atOK {
			return nil, errors.New("paracrine: invalid stored receipt")
		}
		if row[0] == "delivery" {
			by += ".delivered"
		}
		result = append(result, paracrine.Read{MessageID: id, By: paracrine.AgentID(by), At: at})
	}
	return result, nil
}

func (s *Store) Purge(ctx context.Context, options paracrine.PurgeOptions) (int64, error) {
	if options.Before.IsZero() {
		return 0, errors.New("paracrine: purge requires a before timestamp")
	}
	var count int64
	err := s.pool.WithinTransaction(ctx, func(ctx context.Context, tx database.Transaction) error {
		bound := options.Before.UnixMilli()
		if options.IncludeReceipts {
			if _, err := tx.Exec(ctx, "DELETE FROM receipts WHERE message_id IN (SELECT id FROM messages WHERE sent_ms < ?)", bound); err != nil {
				return err
			}
		}
		var err error
		count, err = tx.Exec(ctx, "DELETE FROM messages WHERE sent_ms < ?", bound)
		return err
	})
	if err != nil {
		return 0, err
	}
	return count, nil
}
