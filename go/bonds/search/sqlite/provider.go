// Package sqlite implements full-text search over a SQLite database with FTS5.
package sqlite

import (
	"context"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"errors"
	"strings"
	"unicode/utf16"
	"unicode/utf8"

	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/core/search"
)

type transactionalPool interface {
	database.Pool
	WithinTransaction(context.Context, func(context.Context, database.Transaction) error) error
}

type Provider struct{ pool transactionalPool }

var _ search.Provider = (*Provider)(nil)

const schemaTable = "molecule_search_metadata"

func New(pool database.Pool) (*Provider, error) {
	tx, ok := pool.(transactionalPool)
	if !ok {
		return nil, errors.New("search: SQLite requires a transactional pool")
	}
	return &Provider{pool: tx}, nil
}

type tables struct{ docs, fts string }

func names(index string) (tables, error) {
	if index == "" || len(index) > 1024 || !utf8.ValidString(index) || strings.ContainsRune(index, '\x00') {
		return tables{}, errors.New("search: invalid SQLite index name")
	}
	// Match the shared TypeScript naming so both runtimes can read existing indexes.
	units := utf16.Encode([]rune(index))
	key := make([]byte, 0, len(units)*2)
	for _, unit := range units {
		key = binary.LittleEndian.AppendUint16(key, unit)
	}
	encoded := hex.EncodeToString(key)
	return tables{docs: "molecule_search_docs_" + encoded, fts: "molecule_search_fts_" + encoded}, nil
}

func (p *Provider) CreateIndex(ctx context.Context, index string, schema search.Schema) error {
	table, err := names(index)
	if err != nil {
		return err
	}
	fieldJSON, err := json.Marshal(schema.Searchable)
	if err != nil {
		return err
	}
	return p.pool.WithinTransaction(ctx, func(ctx context.Context, tx database.Transaction) error {
		// A TypeScript caller can drop the physical index without removing Go's
		// metadata. A fresh pair should honor the schema passed in this call.
		existing, err := count(ctx, tx, `SELECT count(*) FROM sqlite_schema WHERE type='table' AND name=$1`, table.docs)
		if err != nil {
			return err
		}
		for _, sql := range []string{
			`CREATE TABLE IF NOT EXISTS ` + table.docs + ` (rowid INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE,
				document TEXT NOT NULL CHECK(json_type(document) = 'object'))`,
			`CREATE VIRTUAL TABLE IF NOT EXISTS ` + table.fts + ` USING fts5(content)`,
			`CREATE TABLE IF NOT EXISTS ` + schemaTable + ` (index_name TEXT NOT NULL PRIMARY KEY, searchable TEXT NOT NULL)`,
		} {
			if _, err := tx.Exec(ctx, sql); err != nil {
				return err
			}
		}
		if existing == 0 {
			if _, err := tx.Exec(ctx, `DELETE FROM `+schemaTable+` WHERE index_name=$1`, table.docs); err != nil {
				return err
			}
		}
		if _, err := tx.Exec(ctx, `INSERT INTO `+schemaTable+` (index_name, searchable) VALUES ($1, $2) ON CONFLICT DO NOTHING`, table.docs, string(fieldJSON)); err != nil {
			return err
		}
		rows, err := tx.Query(ctx, `SELECT searchable FROM `+schemaTable+` WHERE index_name=$1`, table.docs)
		if err != nil {
			return err
		}
		if len(rows.Values) != 1 || len(rows.Values[0]) != 1 {
			return errors.New("search: missing SQLite searchable field configuration")
		}
		configuration, ok := rows.Values[0][0].(string)
		var fields []string
		if !ok || json.Unmarshal([]byte(configuration), &fields) != nil {
			return errors.New("search: invalid SQLite searchable field configuration")
		}
		return createTriggers(ctx, tx, table, fields)
	})
}

// createTriggers gives Go-created indexes the same write contract as the TypeScript
// provider. SQLite trigger DDL accepts literals, so embed only hex digits.
func createTriggers(ctx context.Context, tx database.Transaction, table tables, fields []string) error {
	filter := ""
	if fields != nil {
		encoded, err := json.Marshal(fields)
		if err != nil {
			return err
		}
		filter = ` AND field.key IN (SELECT value FROM json_each(CAST(X'` + hex.EncodeToString(encoded) + `' AS TEXT)))`
	}
	content := `(SELECT coalesce(group_concat(part.value, ' '), '')
		FROM json_each(new.document) AS field,
		json_each(CASE WHEN field.type = 'array' THEN field.value ELSE json_array(field.atom) END) AS part
		WHERE field.type IN ('text', 'array') AND part.type = 'text'` + filter + `)`
	for _, statement := range []string{
		`CREATE TRIGGER IF NOT EXISTS ` + table.docs + `_insert AFTER INSERT ON ` + table.docs + ` BEGIN
			INSERT INTO ` + table.fts + `(rowid, content) VALUES (new.rowid, ` + content + `); END`,
		`CREATE TRIGGER IF NOT EXISTS ` + table.docs + `_update AFTER UPDATE OF document ON ` + table.docs + ` BEGIN
			UPDATE ` + table.fts + ` SET content = ` + content + ` WHERE rowid = new.rowid; END`,
		`CREATE TRIGGER IF NOT EXISTS ` + table.docs + `_delete AFTER DELETE ON ` + table.docs + ` BEGIN
			DELETE FROM ` + table.fts + ` WHERE rowid = old.rowid; END`,
	} {
		if _, err := tx.Exec(ctx, statement); err != nil {
			return err
		}
	}
	return nil
}

func (p *Provider) DeleteIndex(ctx context.Context, index string) error {
	table, err := names(index)
	if err != nil {
		return err
	}
	return p.pool.WithinTransaction(ctx, func(ctx context.Context, tx database.Transaction) error {
		if _, err := tx.Exec(ctx, `DROP TABLE IF EXISTS `+table.docs); err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, `DROP TABLE IF EXISTS `+table.fts); err != nil {
			return err
		}
		exists, err := count(ctx, tx, `SELECT count(*) FROM sqlite_schema WHERE type='table' AND name=$1`, schemaTable)
		if err != nil || exists == 0 {
			return err
		}
		_, err = tx.Exec(ctx, `DELETE FROM `+schemaTable+` WHERE index_name = $1`, table.docs)
		return err
	})
}

func (p *Provider) Index(ctx context.Context, index string, document search.Document) error {
	table, err := names(index)
	if err != nil {
		return err
	}
	return p.pool.WithinTransaction(ctx, func(ctx context.Context, tx database.Transaction) error {
		return writeIndex(ctx, tx, table, document)
	})
}

func validDocumentID(id string) bool {
	return id != "" && len(id) <= 4096 && utf8.ValidString(id) && !strings.ContainsRune(id, '\x00')
}

func writeIndex(ctx context.Context, tx database.Transaction, table tables, document search.Document) error {
	if !validDocumentID(document.ID) {
		return errors.New("search: invalid SQLite document ID")
	}
	if document.Fields == nil {
		document.Fields = map[string]any{}
	}
	wire, err := json.Marshal(document.Fields)
	if err != nil {
		return errors.New("search: invalid document JSON")
	}
	rows, err := tx.Query(ctx, `INSERT INTO `+table.docs+` (id, document) VALUES ($1, $2)
		ON CONFLICT(id) DO UPDATE SET document = excluded.document RETURNING rowid`, document.ID, string(wire))
	if err != nil {
		return err
	}
	if len(rows.Values) != 1 {
		return errors.New("search: document row could not be indexed")
	}
	// Existing TypeScript indexes already maintain FTS through database triggers.
	triggers, err := count(ctx, tx, `SELECT count(*) FROM sqlite_schema WHERE type='trigger' AND name IN ($1,$2)`, table.docs+"_insert", table.docs+"_update")
	if err != nil || triggers == 2 {
		return err
	}
	rowID := rows.Values[0][0]
	if _, err := tx.Exec(ctx, `DELETE FROM `+table.fts+` WHERE rowid = $1`, rowID); err != nil {
		return err
	}
	_, err = tx.Exec(ctx, `INSERT INTO `+table.fts+` (rowid, content) SELECT $1, coalesce(group_concat(part.value, ' '), '')
		FROM json_each($2) AS field, json_each(CASE WHEN field.type = 'array' THEN field.value ELSE json_array(field.atom) END) AS part
		LEFT JOIN `+schemaTable+` AS meta ON meta.index_name = $3
		WHERE field.type IN ('text', 'array') AND part.type = 'text'
		AND (meta.searchable IS NULL OR meta.searchable = 'null' OR field.key IN (SELECT value FROM json_each(meta.searchable)))`, rowID, string(wire), table.docs)
	return err
}

func (p *Provider) BulkIndex(ctx context.Context, index string, documents []search.Document) (search.BulkResult, error) {
	result := search.BulkResult{Errors: make(map[string]string)}
	if len(documents) == 0 {
		return result, nil
	}
	table, err := names(index)
	if err != nil {
		return result, err
	}
	// Each document uses its own transaction so a failed FTS write does not
	// keep the corresponding document or disturb already committed members.
	for _, document := range documents {
		if err := ctx.Err(); err != nil {
			return result, err
		}
		err := p.pool.WithinTransaction(ctx, func(ctx context.Context, tx database.Transaction) error {
			return writeIndex(ctx, tx, table, document)
		})
		if err != nil {
			result.Failed++
			result.Errors[document.ID] = "search: document could not be indexed"
		} else {
			result.Indexed++
		}
	}
	return result, ctx.Err()
}

func (p *Provider) Get(ctx context.Context, index, id string) (map[string]any, error) {
	table, err := names(index)
	if err != nil {
		return nil, err
	}
	rows, err := p.pool.Query(ctx, `SELECT document FROM `+table.docs+` WHERE id=$1`, id)
	if err != nil || len(rows.Values) == 0 {
		return nil, err
	}
	return decodeDocument(rows.Values[0][0])
}

func (p *Provider) Delete(ctx context.Context, index, id string) error {
	return p.BulkDelete(ctx, index, []string{id})
}

func (p *Provider) BulkDelete(ctx context.Context, index string, ids []string) error {
	if len(ids) == 0 {
		return nil
	}
	table, err := names(index)
	if err != nil {
		return err
	}
	encoded, err := json.Marshal(ids)
	if err != nil {
		return err
	}
	return p.pool.WithinTransaction(ctx, func(ctx context.Context, tx database.Transaction) error {
		if _, err := tx.Exec(ctx, `DELETE FROM `+table.fts+` WHERE rowid IN (SELECT rowid FROM `+table.docs+` WHERE id IN (SELECT value FROM json_each($1)))`, string(encoded)); err != nil {
			return err
		}
		_, err := tx.Exec(ctx, `DELETE FROM `+table.docs+` WHERE id IN (SELECT value FROM json_each($1))`, string(encoded))
		return err
	})
}

func decodeDocument(value any) (map[string]any, error) {
	text, ok := value.(string)
	if !ok {
		return nil, errors.New("search: invalid stored SQLite document")
	}
	var document map[string]any
	if err := json.Unmarshal([]byte(text), &document); err != nil || document == nil {
		return nil, errors.New("search: invalid stored SQLite document")
	}
	return document, nil
}

func count(ctx context.Context, executor database.Executor, sql string, args ...any) (int64, error) {
	rows, err := executor.Query(ctx, sql, args...)
	if err != nil {
		return 0, err
	}
	if len(rows.Values) != 1 || len(rows.Values[0]) != 1 {
		return 0, errors.New("search: invalid SQLite count")
	}
	result, ok := rows.Values[0][0].(int64)
	if !ok {
		return 0, errors.New("search: invalid SQLite count")
	}
	return result, nil
}
