package file

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path"
	"strings"
	"time"

	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/core/paracrine"
)

const retainedDirectory = "legacy-unreadable"
const epoch = "1970-01-01T00:00:00.000Z"

type migration struct {
	root *os.Root
	now  time.Time
	tx   database.Transaction
}

func (s *Store) importLegacy(ctx context.Context) error {
	root, err := os.OpenRoot(s.root)
	if err != nil {
		return err
	}
	defer root.Close()
	return s.pool.WithinTransaction(ctx, func(ctx context.Context, tx database.Transaction) error {
		done, err := tx.Query(ctx, "SELECT value FROM migration WHERE key = 'legacy-complete'")
		if err != nil || len(done.Values) != 0 {
			return err
		}
		importer := migration{root: root, now: s.now(), tx: tx}
		if err := importer.recoverRetained(ctx); err != nil {
			return err
		}
		if err := importer.messages(ctx); err != nil {
			return err
		}
		if err := importer.receipts(ctx); err != nil {
			return err
		}
		_, err = tx.Exec(ctx, "INSERT INTO migration (key, value) VALUES ('legacy-complete', 'done')")
		return err
	})
}

func (m migration) entries(dir string) ([]fs.DirEntry, error) {
	info, err := m.root.Lstat(dir)
	if errors.Is(err, fs.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	if !info.IsDir() {
		return nil, fmt.Errorf("paracrine: legacy path %q must be a directory", dir)
	}
	return fs.ReadDir(m.root.FS(), dir)
}

func (m migration) recordRetained(ctx context.Context, quarantine, original string) error {
	_, err := m.tx.Exec(ctx, "INSERT OR IGNORE INTO legacy_unreadable (path, original_path) VALUES (?, ?)", quarantine, original)
	return err
}

func (m migration) recoverRetained(ctx context.Context) error {
	info, err := m.root.Lstat(retainedDirectory)
	if errors.Is(err, fs.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	if !info.IsDir() {
		return errors.New("paracrine: legacy quarantine must be a directory")
	}
	return fs.WalkDir(m.root.FS(), retainedDirectory, func(name string, entry fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if err := ctx.Err(); err != nil {
			return err
		}
		if entry.Type().IsRegular() {
			return m.recordRetained(ctx, name, strings.TrimPrefix(name, retainedDirectory+"/"))
		}
		return nil
	})
}

func (m migration) legacyJSON(ctx context.Context, filename string) ([]byte, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	body, err := m.root.ReadFile(filename)
	if err != nil || json.Valid(body) {
		return body, err
	}
	info, err := m.root.Lstat(filename)
	if err != nil {
		return nil, err
	}
	if m.now.Sub(info.ModTime()) < time.Minute {
		return nil, fmt.Errorf("paracrine: retry recently modified legacy JSON %q", filename)
	}
	destination := path.Join(retainedDirectory, filename)
	if err := m.root.MkdirAll(path.Dir(destination), 0o700); err != nil {
		return nil, err
	}
	// Link first so an existing quarantine file can never be overwritten.
	if err := m.root.Link(filename, destination); errors.Is(err, fs.ErrExist) {
		existing, readErr := m.root.ReadFile(destination)
		if readErr != nil {
			return nil, readErr
		}
		if !bytes.Equal(body, existing) {
			return nil, fmt.Errorf("paracrine: conflicting retained legacy file %q", destination)
		}
	} else if err != nil {
		return nil, err
	}
	if err := m.root.Remove(filename); err != nil {
		return nil, err
	}
	return nil, m.recordRetained(ctx, destination, filename)
}

func legacyTime(text string) (time.Time, bool) {
	if len(text) > 32 {
		return time.Time{}, false
	}
	for _, layout := range []string{time.RFC3339Nano, "2006-01-02T15:04:05Z0700", "2006-01-02 15:04:05", time.DateOnly} {
		if parsed, err := time.Parse(layout, text); err == nil {
			return parsed, true
		}
	}
	return time.Time{}, false
}

func parseLegacyMessage(raw []byte, mailbox string) (paracrine.Message, int64, bool) {
	var message struct {
		ID       string            `json:"id"`
		From     paracrine.AgentID `json:"from"`
		To       paracrine.AgentID `json:"to"`
		Body     *string           `json:"body"`
		SentAt   string            `json:"sentAt"`
		Subject  json.RawMessage   `json:"subject"`
		ThreadID json.RawMessage   `json:"threadId"`
	}
	if json.Unmarshal(raw, &message) != nil || !messageID.MatchString(message.ID) ||
		!paracrine.ValidAgentID(message.From) || string(message.To) != mailbox || message.Body == nil {
		return paracrine.Message{}, 0, false
	}
	date, ok := legacyTime(message.SentAt)
	if !ok {
		return paracrine.Message{}, 0, false
	}
	input := paracrine.SendInput{From: message.From, To: message.To, Body: *message.Body}
	for _, field := range []struct {
		raw    json.RawMessage
		target **string
	}{{message.Subject, &input.Subject}, {message.ThreadID, &input.ThreadID}} {
		if len(field.raw) > 0 && (json.Unmarshal(field.raw, field.target) != nil || *field.target == nil) {
			return paracrine.Message{}, 0, false
		}
	}
	return paracrine.Message{ID: message.ID, SentAt: message.SentAt, SendInput: input}, date.UnixMilli(), true
}

func (m migration) messages(ctx context.Context) error {
	pending, err := m.entries("pending")
	if err != nil {
		return err
	}
	for _, entry := range pending {
		id := paracrine.AgentID(entry.Name())
		if entry.IsDir() && paracrine.ValidAgentID(id) {
			if err := register(ctx, m.tx, id, m.now); err != nil {
				return err
			}
		}
	}
	mailboxes, err := m.entries("messages")
	if err != nil {
		return err
	}
	for _, mailbox := range mailboxes {
		name := mailbox.Name()
		if !mailbox.IsDir() || name != paracrine.Broadcast && !paracrine.ValidAgentID(paracrine.AgentID(name)) {
			continue
		}
		dir := path.Join("messages", name)
		files, err := m.entries(dir)
		if err != nil {
			return err
		}
		for _, file := range files {
			if !file.Type().IsRegular() || !strings.HasSuffix(file.Name(), ".json") {
				continue
			}
			raw, err := m.legacyJSON(ctx, path.Join(dir, file.Name()))
			if err != nil {
				return err
			}
			message, ms, ok := parseLegacyMessage(raw, name)
			if ok {
				if err := m.importMessage(ctx, message, ms); err != nil {
					return err
				}
			}
		}
	}
	return nil
}

func (m migration) importMessage(ctx context.Context, message paracrine.Message, ms int64) error {
	inserted, err := m.tx.Exec(ctx, `
		INSERT OR IGNORE INTO messages (id, sender, recipient, subject, body, sent_at, sent_ms, thread_id)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?)`, message.ID, string(message.From), string(message.To), optional(message.Subject),
		message.Body, message.SentAt, ms, optional(message.ThreadID))
	if err != nil || inserted == 0 {
		return err
	}
	if err := createDeliveries(ctx, m.tx, message.ID, message.To, ms); err != nil {
		return err
	}
	_, err = m.tx.Exec(ctx, `
		UPDATE deliveries SET state = 'acknowledged', claim_token = NULL, claimed_at = NULL
		WHERE message_id = ? AND state = 'pending' AND EXISTS (
			SELECT 1 FROM receipts r WHERE r.message_id = deliveries.message_id AND r.recipient = deliveries.recipient
		)`, message.ID)
	return err
}

func (m migration) receipts(ctx context.Context) error {
	directories, err := m.entries("reads")
	if err != nil {
		return err
	}
	for _, message := range directories {
		id := message.Name()
		if !message.IsDir() || !messageID.MatchString(id) {
			continue
		}
		dir := path.Join("reads", id)
		files, err := m.entries(dir)
		if err != nil {
			return err
		}
		for _, file := range files {
			name, jsonFile := strings.CutSuffix(file.Name(), ".json")
			if !jsonFile || !file.Type().IsRegular() {
				continue
			}
			raw, err := m.legacyJSON(ctx, path.Join(dir, file.Name()))
			if err != nil {
				return err
			}
			if raw != nil && paracrine.ValidAgentID(paracrine.AgentID(name)) {
				if err := m.importReceipt(ctx, id, name, raw); err != nil {
					return err
				}
			}
		}
	}
	return nil
}

func (m migration) importReceipt(ctx context.Context, id, reader string, raw []byte) error {
	var receipt struct {
		At *string `json:"at"`
	}
	at := epoch
	if json.Unmarshal(raw, &receipt) == nil && receipt.At != nil {
		at = *receipt.At
	} else {
		rows, err := m.tx.Query(ctx, "SELECT sent_at FROM messages WHERE id = ?", id)
		if err != nil {
			return err
		}
		if len(rows.Values) > 0 {
			if date, ok := rows.Values[0][0].(string); ok {
				at = date
			}
		}
	}
	if _, err := m.tx.Exec(ctx, `INSERT OR IGNORE INTO receipts (message_id, kind, recipient, at, legacy) VALUES (?, 'read', ?, ?, 1)`, id, reader, at); err != nil {
		return err
	}
	_, err := m.tx.Exec(ctx, `UPDATE deliveries SET state = 'acknowledged', claim_token = NULL, claimed_at = NULL
		WHERE message_id = ? AND recipient = ?`, id, reader)
	return err
}
