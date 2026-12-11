// Package pgvector implements vector storage using PostgreSQL and the vector extension.
package pgvector

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"net/url"
	"os"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode/utf16"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/molecule-dev/molecule/go/core/vectorstore"
	"github.com/molecule-dev/molecule/go/internal/vectorstoreutil"
)

// Config selects the PostgreSQL database and collection namespace.
type Config struct {
	URL           string `json:"-"`
	Schema        string
	Prefix        string
	DefaultMetric vectorstore.Metric
	MaxConns      int32
	// TypeScriptLayout shares table names with an existing TypeScript vector store.
	TypeScriptLayout bool
}

// Provider owns the PostgreSQL connection pool and collection namespace.
type Provider struct {
	pool             *pgxpool.Pool
	schema           string
	prefix           string
	defaultMetric    vectorstore.Metric
	initMu           sync.Mutex
	initialized      bool
	discoverLayout   bool
	typeScriptLayout bool
}

var _ vectorstore.Provider = (*Provider)(nil)

const (
	goPrefix         = "mol_vectors_go_"
	typeScriptPrefix = "mol_vectors_"
)

func (Config) String() string        { return "PostgreSQL vector store configuration" }
func (c Config) GoString() string    { return c.String() }
func (*Provider) String() string     { return "PostgreSQL vector store provider" }
func (p *Provider) GoString() string { return p.String() }

// Open prepares the provider; the first operation initializes its catalog.
func Open(ctx context.Context, config Config) (*Provider, error) {
	if config.URL == "" {
		config.URL = os.Getenv("DATABASE_URL")
	}
	if config.URL == "" {
		return nil, errors.New("pgvector: PostgreSQL URL is required")
	}
	address, err := url.Parse(config.URL)
	if err != nil || (address.Scheme != "postgres" && address.Scheme != "postgresql") {
		return nil, errors.New("pgvector: invalid PostgreSQL URL")
	}
	if config.Schema == "" {
		config.Schema = "public"
	}
	discoverLayout := config.Prefix == "" && !config.TypeScriptLayout
	if config.Prefix == "" {
		config.Prefix = goPrefix
		if config.TypeScriptLayout {
			config.Prefix = typeScriptPrefix
		}
	}
	typeScriptLayout := config.TypeScriptLayout || config.Prefix == typeScriptPrefix
	maxPrefix := 63 - len("v_") - 32
	if typeScriptLayout {
		maxPrefix = 63 - len("collections")
	}
	if len(config.Schema) > 63 || len(config.Prefix) > maxPrefix || strings.ContainsRune(config.Schema+config.Prefix, 0) {
		return nil, errors.New("pgvector: invalid schema or namespace prefix")
	}
	metric, err := vectorstoreutil.ResolveMetric(config.DefaultMetric)
	if err != nil {
		return nil, err
	}
	poolConfig, err := pgxpool.ParseConfig(config.URL)
	if err != nil {
		return nil, errors.New("pgvector: invalid PostgreSQL pool configuration")
	}
	poolConfig.MaxConns = config.MaxConns
	if poolConfig.MaxConns <= 0 {
		poolConfig.MaxConns = 5
	}
	pool, err := pgxpool.NewWithConfig(ctx, poolConfig)
	if err != nil {
		return nil, errors.New("pgvector: could not initialize PostgreSQL pool")
	}
	return &Provider{pool: pool, schema: config.Schema, prefix: config.Prefix, defaultMetric: metric,
		discoverLayout: discoverLayout, typeScriptLayout: typeScriptLayout}, nil
}

func (*Provider) Name() string { return "pgvector" }

// Close releases the PostgreSQL connection pool.
func (p *Provider) Close() {
	if p.pool != nil {
		p.pool.Close()
	}
}

func (p *Provider) qualify(name string) string {
	return pgx.Identifier{p.schema, p.prefix + name}.Sanitize()
}

func (p *Provider) table(name string) string {
	if p.typeScriptLayout {
		return p.qualify(typeScriptName(name))
	}
	id := sha256.Sum256([]byte(name))
	return p.qualify("v_" + hex.EncodeToString(id[:16]))
}

func typeScriptName(name string) string {
	var safe strings.Builder
	for _, unit := range utf16.Encode([]rune(name)) {
		if unit >= 'a' && unit <= 'z' || unit >= 'A' && unit <= 'Z' || unit >= '0' && unit <= '9' || unit == '_' {
			safe.WriteByte(byte(unit))
		} else {
			safe.WriteByte('_')
		}
	}
	return safe.String()
}

func (p *Provider) scope() string { return p.qualify("collections") }

func rollback(tx pgx.Tx) {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	_ = tx.Rollback(ctx)
}

func (p *Provider) initialize(ctx context.Context) error {
	if p.pool == nil {
		return errors.New("pgvector: open a PostgreSQL connection pool first")
	}
	p.initMu.Lock()
	defer p.initMu.Unlock()
	if p.initialized {
		return nil
	}
	tx, err := p.pool.Begin(ctx)
	if err != nil {
		return err
	}
	defer rollback(tx)
	if _, err = tx.Exec(ctx, "SELECT pg_advisory_xact_lock(hashtextextended('molecule/pgvector/setup', 0))"); err != nil {
		return err
	}
	if _, err = tx.Exec(ctx, "CREATE EXTENSION IF NOT EXISTS vector"); err != nil {
		return err
	}
	prefix, layout := p.prefix, p.typeScriptLayout
	if p.discoverLayout {
		var native, legacy bool
		legacyCatalog := pgx.Identifier{p.schema, typeScriptPrefix + "collections"}.Sanitize()
		const catalogCheck = `(SELECT count(*) = 3 FROM pg_catalog.pg_attribute
			WHERE attrelid=to_regclass(%s) AND attname IN ('name','dimension','metric') AND NOT attisdropped)`
		query := "SELECT " + strings.Replace(catalogCheck, "%s", "$1", 1) + ", " + strings.Replace(catalogCheck, "%s", "$2", 1)
		if err = tx.QueryRow(ctx, query, p.scope(), legacyCatalog).Scan(&native, &legacy); err != nil {
			return err
		}
		if legacy && !native {
			prefix, layout = typeScriptPrefix, true
		}
	}
	catalog := pgx.Identifier{p.schema, prefix + "collections"}.Sanitize()
	if _, err = tx.Exec(ctx, "CREATE TABLE IF NOT EXISTS "+catalog+` (
		name TEXT PRIMARY KEY, dimension INTEGER NOT NULL, metric TEXT NOT NULL DEFAULT 'cosine',
		created_at TIMESTAMPTZ NOT NULL DEFAULT now()
	)`); err != nil {
		return err
	}
	if err = tx.Commit(ctx); err != nil {
		return err
	}
	p.prefix, p.typeScriptLayout = prefix, layout
	p.initialized = true
	return nil
}

func (p *Provider) withCollection(ctx context.Context, name string, write bool, change func(pgx.Tx, vectorstore.Collection) error) error {
	if err := p.initialize(ctx); err != nil {
		return err
	}
	if p.typeScriptLayout {
		identifier := typeScriptName(name)
		if identifier == "collections" || len(p.prefix)+len(identifier) > 63 {
			return errors.New("pgvector: collection name cannot share the TypeScript table namespace")
		}
	}
	tx, err := p.pool.Begin(ctx)
	if err != nil {
		return err
	}
	defer rollback(tx)
	lock := "pg_advisory_xact_lock_shared"
	if write {
		lock = "pg_advisory_xact_lock"
	}
	if _, err = tx.Exec(ctx, "SELECT "+lock+"(hashtextextended($1, 0))", p.table(name)); err != nil {
		return err
	}
	collection := vectorstore.Collection{}
	err = tx.QueryRow(ctx, "SELECT name, dimension, metric FROM "+p.scope()+" WHERE name = $1", name).
		Scan(&collection.Name, &collection.Dimension, &collection.Metric)
	if err != nil && !errors.Is(err, pgx.ErrNoRows) {
		return err
	}
	if err = change(tx, collection); err != nil {
		return err
	}
	return tx.Commit(ctx)
}

func (p *Provider) Create(ctx context.Context, config vectorstore.Collection) error {
	if config.Name == "" || config.Dimension <= 0 || config.Dimension > 16000 {
		return errors.New("pgvector: a collection name and dimension from 1 through 16000 are required")
	}
	if config.Metric == "" {
		config.Metric = p.defaultMetric
	}
	metric, err := vectorstoreutil.ResolveMetric(config.Metric)
	if err != nil {
		return err
	}
	return p.withCollection(ctx, config.Name, true, func(tx pgx.Tx, existing vectorstore.Collection) error {
		if existing.Name != "" {
			if existing.Dimension == config.Dimension {
				return nil
			}
			return vectorstore.ErrDimension
		}
		table := p.table(config.Name)
		if _, err := tx.Exec(ctx, "CREATE TABLE "+table+` (
			id TEXT PRIMARY KEY, embedding vector(`+strconv.Itoa(config.Dimension)+`) NOT NULL,
			metadata JSONB, content TEXT, created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
			updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
		)`); err != nil {
			return err
		}
		if config.Dimension <= 2000 {
			_, opClass := operators(metric)
			if _, err := tx.Exec(ctx, "CREATE INDEX ON "+table+" USING hnsw (embedding "+opClass+")"); err != nil {
				return err
			}
		}
		if p.typeScriptLayout {
			if _, err := tx.Exec(ctx, "CREATE INDEX ON "+table+" USING gin (metadata jsonb_path_ops)"); err != nil {
				return err
			}
		}
		_, err := tx.Exec(ctx, "INSERT INTO "+p.scope()+" (name, dimension, metric) VALUES ($1, $2, $3)", config.Name, config.Dimension, metric)
		return err
	})
}

func (p *Provider) DeleteCollection(ctx context.Context, name string) error {
	return p.withCollection(ctx, name, true, func(tx pgx.Tx, existing vectorstore.Collection) error {
		if existing.Name == "" {
			return nil
		}
		if _, err := tx.Exec(ctx, "DROP TABLE IF EXISTS "+p.table(name)); err != nil {
			return err
		}
		_, err := tx.Exec(ctx, "DELETE FROM "+p.scope()+" WHERE name = $1", name)
		return err
	})
}

func (p *Provider) Collections(ctx context.Context) ([]string, error) {
	if err := p.initialize(ctx); err != nil {
		return nil, err
	}
	rows, err := p.pool.Query(ctx, "SELECT name FROM "+p.scope()+" ORDER BY name")
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, pgx.RowTo[string])
}

func (p *Provider) Upsert(ctx context.Context, name string, records []vectorstore.Record) error {
	if len(records) == 0 {
		return ctx.Err()
	}
	return p.withCollection(ctx, name, true, func(tx pgx.Tx, collection vectorstore.Collection) error {
		if collection.Name == "" {
			return vectorstore.ErrMissingCollection
		}
		statement := "INSERT INTO " + p.table(name) + ` (id, embedding, metadata, content) VALUES ($1, $2::text::vector, $3, $4)
		ON CONFLICT (id) DO UPDATE SET embedding = EXCLUDED.embedding, metadata = EXCLUDED.metadata,
		content = EXCLUDED.content, updated_at = now()`
		for _, record := range records {
			embedding, err := encode(record.Embedding, collection.Dimension)
			if err != nil {
				return err
			}
			if _, err = tx.Exec(ctx, statement, record.ID, embedding, record.Metadata, record.Content); err != nil {
				return err
			}
		}
		return nil
	})
}

func (p *Provider) Delete(ctx context.Context, name string, ids []string) error {
	if len(ids) == 0 {
		return ctx.Err()
	}
	return p.withCollection(ctx, name, true, func(tx pgx.Tx, collection vectorstore.Collection) error {
		if collection.Name == "" {
			return vectorstore.ErrMissingCollection
		}
		_, err := tx.Exec(ctx, "DELETE FROM "+p.table(name)+" WHERE id = ANY($1)", ids)
		return err
	})
}

func (p *Provider) Fetch(ctx context.Context, name string, ids []string) ([]vectorstore.Record, error) {
	result := make([]vectorstore.Record, 0)
	if len(ids) == 0 {
		return result, ctx.Err()
	}
	err := p.withCollection(ctx, name, false, func(tx pgx.Tx, collection vectorstore.Collection) error {
		if collection.Name == "" {
			return vectorstore.ErrMissingCollection
		}
		rows, err := tx.Query(ctx, "SELECT id, embedding::text, metadata, content FROM "+p.table(name)+" WHERE id = ANY($1)", ids)
		if err != nil {
			return err
		}
		defer rows.Close()
		for rows.Next() {
			record, err := readRecord(rows, nil)
			if err != nil {
				return err
			}
			result = append(result, record)
		}
		return rows.Err()
	})
	return result, err
}

func encode(embedding []float64, dimension int) (string, error) {
	if err := vectorstore.Validate(embedding, dimension); err != nil {
		return "", err
	}
	value, err := json.Marshal(embedding)
	return string(value), err
}

func readRecord(row pgx.Row, distance *float64) (vectorstore.Record, error) {
	var record vectorstore.Record
	var embedding string
	var content sql.NullString
	fields := []any{&record.ID, &embedding, &record.Metadata, &content}
	if distance != nil {
		fields = append(fields, distance)
	}
	if err := row.Scan(fields...); err != nil {
		return vectorstore.Record{}, err
	}
	if err := json.Unmarshal([]byte(embedding), &record.Embedding); err != nil {
		return vectorstore.Record{}, err
	}
	if content.Valid {
		record.Content = &content.String
	}
	return record, nil
}

func operators(metric vectorstore.Metric) (string, string) {
	switch metric {
	case vectorstore.Euclidean:
		return "<->", "vector_l2_ops"
	case vectorstore.InnerProduct:
		return "<#>", "vector_ip_ops"
	default:
		return "<=>", "vector_cosine_ops"
	}
}
