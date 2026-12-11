// Package postgres implements full-text search using PostgreSQL tsvectors.
package postgres

import (
	"context"
	"encoding/json"
	"errors"
	"regexp"
	"slices"
	"strings"

	"github.com/molecule-dev/molecule/go/bonds/search/internal/searchwire"
	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/core/search"
)

type transactionalPool interface {
	database.Pool
	WithinTransaction(context.Context, func(context.Context, database.Transaction) error) error
}

type Config struct {
	Pool       database.Pool
	Language   string
	Prefix     string
	DisableGIN bool
}

type Provider struct {
	pool       transactionalPool
	language   string
	prefix     string
	metadata   string
	disableGIN bool
}

var _ search.Provider = (*Provider)(nil)

var prefixPattern = regexp.MustCompile(`^[a-z_][a-z0-9_]{0,39}$`)
var namePattern = regexp.MustCompile(`^[A-Za-z0-9_-]+$`)

func New(config Config) (*Provider, error) {
	pool, ok := config.Pool.(transactionalPool)
	if !ok {
		return nil, errors.New("search: PostgreSQL requires a transactional pool")
	}
	if config.Language == "" {
		config.Language = "english"
	}
	if config.Prefix == "" {
		config.Prefix = "search_"
	}
	if !prefixPattern.MatchString(config.Prefix) {
		return nil, errors.New("search: invalid PostgreSQL index prefix")
	}
	return &Provider{pool: pool, prefix: config.Prefix, language: config.Language, metadata: config.Prefix + "schema_meta", disableGIN: config.DisableGIN}, nil
}

func (p *Provider) table(index string) (string, error) {
	if !namePattern.MatchString(index) || len(p.prefix)+len(index) > 50 {
		return "", errors.New("search: invalid PostgreSQL index name")
	}
	// The TypeScript provider uses unquoted identifiers, so PostgreSQL folds
	// case and substitutes underscores for hyphens. Metadata rejects a second
	// logical name that would otherwise resolve to the same physical table.
	table := p.prefix + strings.ToLower(strings.ReplaceAll(index, "-", "_"))
	if table == p.metadata {
		return "", errors.New("search: index name is reserved for schema storage")
	}
	return table, nil
}

func (p *Provider) CreateIndex(ctx context.Context, index string, schema search.Schema) error {
	table, err := p.table(index)
	if err != nil {
		return err
	}
	if schema.Fields == nil {
		schema.Fields = map[string]search.FieldType{}
	}
	fields, err := json.Marshal(schema.Fields)
	if err != nil {
		return err
	}
	return p.pool.WithinTransaction(ctx, func(ctx context.Context, tx database.Transaction) error {
		if _, err := tx.Query(ctx, `SELECT pg_advisory_xact_lock(hashtext($1)::bigint)`, p.metadata); err != nil {
			return err
		}
		for _, sql := range []string{
			`CREATE TABLE IF NOT EXISTS ` + p.metadata + ` (table_name TEXT PRIMARY KEY, fields JSONB NOT NULL, logical_name TEXT)`,
			`ALTER TABLE ` + p.metadata + ` ADD COLUMN IF NOT EXISTS logical_name TEXT`,
			`CREATE TABLE IF NOT EXISTS ` + table + ` (id TEXT PRIMARY KEY, document JSONB NOT NULL, search_vector TSVECTOR, content TEXT NOT NULL DEFAULT '')`,
			`ALTER TABLE ` + table + ` ADD COLUMN IF NOT EXISTS content TEXT NOT NULL DEFAULT ''`,
			`CREATE INDEX IF NOT EXISTS idx_` + table + `_document ON ` + table + ` USING GIN(document)`,
		} {
			if _, err := tx.Exec(ctx, sql); err != nil {
				return err
			}
		}
		if !p.disableGIN {
			if _, err := tx.Exec(ctx, `CREATE INDEX IF NOT EXISTS idx_`+table+`_search ON `+table+` USING GIN(search_vector)`); err != nil {
				return err
			}
		}
		claimed, err := tx.Exec(ctx, `INSERT INTO `+p.metadata+` (table_name, fields, logical_name) VALUES ($1,$2,$3)
			ON CONFLICT(table_name) DO UPDATE SET fields=EXCLUDED.fields, logical_name=EXCLUDED.logical_name
			WHERE `+p.metadata+`.logical_name IS NULL OR `+p.metadata+`.logical_name = EXCLUDED.logical_name`, table, string(fields), index)
		if err != nil {
			return err
		}
		if claimed != 1 {
			return errors.New("search: PostgreSQL index name collides with an existing index")
		}
		return nil
	})
}

func (p *Provider) DeleteIndex(ctx context.Context, index string) error {
	table, err := p.table(index)
	if err != nil {
		return err
	}
	return p.pool.WithinTransaction(ctx, func(ctx context.Context, tx database.Transaction) error {
		if _, err := tx.Query(ctx, `SELECT pg_advisory_xact_lock(hashtext($1)::bigint)`, p.metadata); err != nil {
			return err
		}
		_, meta, err := p.fields(ctx, tx, table, index)
		if err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, `DROP TABLE IF EXISTS `+table); err != nil {
			return err
		}
		if meta {
			_, err = tx.Exec(ctx, `DELETE FROM `+p.metadata+` WHERE table_name=$1`, table)
		}
		return err
	})
}

func (p *Provider) fields(ctx context.Context, executor database.Executor, table, logical string) (map[string]search.FieldType, bool, error) {
	exists, err := executor.Query(ctx, `SELECT to_regclass($1)::text`, p.metadata)
	if err != nil || len(exists.Values) == 0 || exists.Values[0][0] == nil {
		return nil, false, err
	}
	// Read the row as JSON so metadata from earlier TypeScript builds can be
	// used before any Go index creation adds the logical name column.
	rows, err := executor.Query(ctx, `SELECT CAST(m.fields AS TEXT), row_to_json(m)->>'logical_name' FROM `+p.metadata+` AS m WHERE table_name = $1`, table)
	if err != nil || len(rows.Values) == 0 {
		return nil, true, err
	}
	row := rows.Values[0]
	if row[1] != nil && row[1] != logical {
		return nil, true, errors.New("search: PostgreSQL index name collides with an existing index")
	}
	var fields map[string]search.FieldType
	payload, ok := row[0].(string)
	if !ok || json.Unmarshal([]byte(payload), &fields) != nil {
		return nil, true, errors.New("search: invalid PostgreSQL index metadata")
	}
	return fields, true, nil
}

type indexedDocument struct {
	ID      string          `json:"id"`
	Payload json.RawMessage `json:"document"`
	Content string          `json:"content"`
}

func prepare(doc search.Document) (indexedDocument, error) {
	if err := searchwire.DocumentID(doc.ID); err != nil {
		return indexedDocument{}, err
	}
	if doc.Fields == nil {
		doc.Fields = map[string]any{}
	}
	payload, err := json.Marshal(doc.Fields)
	if err != nil {
		return indexedDocument{}, errors.New("search: invalid document JSON")
	}
	var document map[string]any
	if err := json.Unmarshal(payload, &document); err != nil {
		return indexedDocument{}, err
	}
	var text []string
	// JSON map key order does not convey caller intent in Go. Preserve the
	// deterministic order used by the encoded document.
	keys := make([]string, 0, len(document))
	for key := range document {
		keys = append(keys, key)
	}
	slices.Sort(keys)
	for _, key := range keys {
		switch value := document[key].(type) {
		case string:
			text = append(text, value)
		case []any:
			for _, item := range value {
				if part, ok := item.(string); ok {
					text = append(text, part)
				}
			}
		}
	}
	return indexedDocument{ID: doc.ID, Payload: payload, Content: strings.Join(text, " ")}, nil
}

func (p *Provider) write(ctx context.Context, table string, documents []indexedDocument) error {
	data, err := json.Marshal(documents)
	if err != nil {
		return err
	}
	_, err = p.pool.Exec(ctx, `INSERT INTO `+table+` (id, document, search_vector, content)
		SELECT id, document, to_tsvector($2::text::regconfig, content), content
		FROM jsonb_to_recordset($1::jsonb) AS incoming(id TEXT, document JSONB, content TEXT)
		ON CONFLICT(id) DO UPDATE SET document=EXCLUDED.document, search_vector=EXCLUDED.search_vector, content=EXCLUDED.content`, string(data), p.language)
	return err
}

func (p *Provider) Index(ctx context.Context, index string, document search.Document) error {
	table, err := p.table(index)
	if err != nil {
		return err
	}
	if _, _, err := p.fields(ctx, p.pool, table, index); err != nil {
		return err
	}
	prepared, err := prepare(document)
	if err != nil {
		return err
	}
	return p.write(ctx, table, []indexedDocument{prepared})
}

func (p *Provider) BulkIndex(ctx context.Context, index string, documents []search.Document) (search.BulkResult, error) {
	result := search.BulkResult{Errors: make(map[string]string)}
	if len(documents) == 0 {
		return result, nil
	}
	table, err := p.table(index)
	if err != nil {
		return result, err
	}
	if _, _, err := p.fields(ctx, p.pool, table, index); err != nil {
		return result, err
	}
	markFailed := func(id string) {
		result.Failed++
		result.Errors[id] = "search: document could not be indexed"
	}
	for batch := range slices.Chunk(documents, 250) {
		if err := ctx.Err(); err != nil {
			return result, err
		}
		prepared := make([]indexedDocument, 0, len(batch))
		for _, doc := range batch {
			value, err := prepare(doc)
			if err != nil {
				markFailed(doc.ID)
				continue
			}
			prepared = append(prepared, value)
		}
		if len(prepared) == 0 {
			continue
		}
		if err := p.write(ctx, table, prepared); err == nil {
			result.Indexed += len(prepared)
			continue
		}
		for _, doc := range prepared {
			if err := ctx.Err(); err != nil {
				return result, err
			}
			if err := p.write(ctx, table, []indexedDocument{doc}); err != nil {
				markFailed(doc.ID)
			} else {
				result.Indexed++
			}
		}
	}
	return result, ctx.Err()
}

func (p *Provider) Delete(ctx context.Context, index, id string) error {
	table, err := p.table(index)
	if err != nil {
		return err
	}
	if _, _, err := p.fields(ctx, p.pool, table, index); err != nil {
		return err
	}
	_, err = p.pool.Exec(ctx, `DELETE FROM `+table+` WHERE id=$1`, id)
	return err
}

func (p *Provider) Get(ctx context.Context, index, id string) (map[string]any, error) {
	table, err := p.table(index)
	if err != nil {
		return nil, err
	}
	if _, _, err := p.fields(ctx, p.pool, table, index); err != nil {
		return nil, err
	}
	rows, err := p.pool.Query(ctx, `SELECT CAST(document AS TEXT) FROM `+table+` WHERE id=$1`, id)
	if err != nil || len(rows.Values) == 0 {
		return nil, err
	}
	return decodeDocument(rows.Values[0][0])
}

func decodeDocument(value any) (map[string]any, error) {
	var document map[string]any
	payload, ok := value.(string)
	if !ok || json.Unmarshal([]byte(payload), &document) != nil || document == nil {
		return nil, errors.New("search: invalid PostgreSQL document")
	}
	return document, nil
}
