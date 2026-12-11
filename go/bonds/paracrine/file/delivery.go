package file

import (
	"cmp"
	"context"
	"crypto/rand"
	"errors"
	"path/filepath"
	"slices"
	"time"

	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/core/paracrine"
)

type ClaimOptions struct {
	Since time.Time
	Limit *int
	Lease *time.Duration
}

type ClaimReference struct {
	MessageID   string            `json:"messageId"`
	RecipientID paracrine.AgentID `json:"recipientId"`
	ClaimToken  string            `json:"claimToken"`
}

type Claim struct {
	Message paracrine.Message `json:"message"`
	ClaimReference
}

type ClaimedPending struct {
	Claims []Claim `json:"claims"`
	Hidden int     `json:"hidden"`
}

type Status struct {
	UnreadableLegacyFiles []string `json:"unreadableLegacyFiles"`
}

func (s *Store) Status(ctx context.Context) (Status, error) {
	rows, err := s.pool.Query(ctx, "SELECT path FROM legacy_unreadable ORDER BY path")
	if err != nil {
		return Status{}, err
	}
	result := Status{UnreadableLegacyFiles: make([]string, 0, len(rows.Values))}
	for _, row := range rows.Values {
		path, ok := row[0].(string)
		if !ok || !filepath.IsLocal(path) {
			return Status{}, errors.New("paracrine: invalid stored legacy path")
		}
		result.UnreadableLegacyFiles = append(result.UnreadableLegacyFiles, filepath.Join(s.root, path))
	}
	return result, nil
}

func (s *Store) Pending(ctx context.Context, recipient paracrine.AgentID) ([]string, error) {
	if !paracrine.ValidAgentID(recipient) {
		return nil, errors.New("paracrine: invalid mailbox")
	}
	result := []string{}
	err := s.pool.WithinTransaction(ctx, func(ctx context.Context, tx database.Transaction) error {
		if err := register(ctx, tx, recipient, s.now()); err != nil {
			return err
		}
		rows, err := tx.Query(ctx, "SELECT message_id FROM deliveries WHERE recipient = ? AND state = 'pending' ORDER BY message_id", string(recipient))
		if err != nil {
			return err
		}
		for _, row := range rows.Values {
			id, ok := row[0].(string)
			if !ok {
				return errors.New("paracrine: invalid stored message id")
			}
			result = append(result, id+".json")
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	return result, nil
}

type candidate struct {
	message   paracrine.Message
	group     int64
	sentMS    int64
	oldState  string
	oldToken  any
	claimedAt any
}

const selectable = `SELECT m.id, m.sender, m.recipient, m.subject, m.body, m.sent_at, m.thread_id,
	d.selection_group, d.sent_ms, d.state, d.claim_token, d.claimed_at
	FROM deliveries d JOIN messages m ON m.id = d.message_id
	WHERE d.recipient = ? AND d.selection_group = ? AND d.sent_ms >= ?`

func selection(ctx context.Context, tx database.Transaction, recipient string, since, staleBefore int64, maximum int) ([]candidate, error) {
	var out []candidate
	for _, group := range []int{0, 1} {
		pending, err := tx.Query(ctx, selectable+` AND d.state = 'pending' ORDER BY d.sent_ms, d.message_id LIMIT ?`,
			recipient, group, since, maximum+1)
		if err != nil {
			return nil, err
		}
		stale, err := tx.Query(ctx, selectable+` AND d.state = 'claimed' AND d.claimed_at <= ? ORDER BY d.sent_ms, d.message_id LIMIT ?`,
			recipient, group, since, staleBefore, maximum+1)
		if err != nil {
			return nil, err
		}
		for _, row := range append(pending.Values, stale.Values...) {
			message, err := messageFrom(row)
			group, groupOK := row[7].(int64)
			sentMS, timeOK := row[8].(int64)
			state, stateOK := row[9].(string)
			if err != nil || !groupOK || !timeOK || !stateOK {
				return nil, errors.New("paracrine: invalid stored delivery")
			}
			out = append(out, candidate{message: message, group: group, sentMS: sentMS, oldState: state, oldToken: row[10], claimedAt: row[11]})
		}
	}
	slices.SortFunc(out, func(a, b candidate) int {
		return cmp.Or(cmp.Compare(a.group, b.group), cmp.Compare(a.sentMS, b.sentMS), cmp.Compare(a.message.ID, b.message.ID))
	})
	return out, nil
}

func (s *Store) ClaimPending(ctx context.Context, recipient paracrine.AgentID, options ClaimOptions) (ClaimedPending, error) {
	if !paracrine.ValidAgentID(recipient) {
		return ClaimedPending{}, errors.New("paracrine: invalid mailbox")
	}
	maximum := 5
	if options.Limit != nil {
		maximum = min(20, max(0, *options.Limit))
	}
	lease := 30 * time.Second
	if options.Lease != nil && *options.Lease >= 0 {
		lease = *options.Lease
	}
	result := ClaimedPending{Claims: []Claim{}}
	err := s.pool.WithinTransaction(ctx, func(ctx context.Context, tx database.Transaction) error {
		now := s.now()
		if err := register(ctx, tx, recipient, now); err != nil || maximum == 0 {
			return err
		}
		candidates, err := selection(ctx, tx, string(recipient), lowerBound(options.Since), now.Add(-lease).UnixMilli(), maximum)
		if err != nil {
			return err
		}
		for _, row := range candidates[:min(len(candidates), maximum)] {
			token := rand.Text()
			updated, err := tx.Exec(ctx, `
				UPDATE deliveries SET state = 'claimed', claim_token = ?, claimed_at = ?
				WHERE message_id = ? AND recipient = ? AND state = ? AND claim_token IS ? AND claimed_at IS ?`,
				token, now.UnixMilli(), row.message.ID, string(recipient), row.oldState, row.oldToken, row.claimedAt)
			if err != nil {
				return err
			}
			if updated == 1 {
				result.Claims = append(result.Claims, Claim{
					Message: row.message, ClaimReference: ClaimReference{
						MessageID: row.message.ID, RecipientID: recipient, ClaimToken: token,
					},
				})
			}
		}
		result.Hidden = len(candidates) - len(result.Claims)
		return nil
	})
	if err != nil {
		return ClaimedPending{}, err
	}
	return result, nil
}

func validateClaims(claims []ClaimReference) error {
	for _, claim := range claims {
		if !messageID.MatchString(claim.MessageID) || !paracrine.ValidAgentID(claim.RecipientID) {
			return errors.New("paracrine: invalid message id or mailbox")
		}
	}
	return nil
}

func (s *Store) AcknowledgeClaims(ctx context.Context, claims []ClaimReference, by paracrine.AgentID) error {
	if !paracrine.ValidAgentID(by) {
		return errors.New("paracrine: invalid reader")
	}
	if err := validateClaims(claims); err != nil {
		return err
	}
	return s.pool.WithinTransaction(ctx, func(ctx context.Context, tx database.Transaction) error {
		for _, claim := range claims {
			updated, err := tx.Exec(ctx, `
				UPDATE deliveries SET state = 'acknowledged', claim_token = NULL, claimed_at = NULL
				WHERE message_id = ? AND recipient = ? AND state = 'claimed' AND claim_token = ?`,
				claim.MessageID, string(claim.RecipientID), claim.ClaimToken)
			if err != nil {
				return err
			}
			if updated == 1 {
				if _, err := tx.Exec(ctx, `INSERT OR IGNORE INTO receipts (message_id, kind, recipient, at, legacy)
					VALUES (?, 'delivery', ?, ?, 0)`, claim.MessageID, string(claim.RecipientID), iso(s.now())); err != nil {
					return err
				}
			}
		}
		return nil
	})
}

func (s *Store) ReleaseClaims(ctx context.Context, claims []ClaimReference) error {
	if err := validateClaims(claims); err != nil {
		return err
	}
	return s.pool.WithinTransaction(ctx, func(ctx context.Context, tx database.Transaction) error {
		for _, claim := range claims {
			if _, err := tx.Exec(ctx, `
				UPDATE deliveries SET state = 'pending', claim_token = NULL, claimed_at = NULL
				WHERE message_id = ? AND recipient = ? AND state = 'claimed' AND claim_token = ?`,
				claim.MessageID, string(claim.RecipientID), claim.ClaimToken); err != nil {
				return err
			}
		}
		return nil
	})
}
