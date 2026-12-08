// Package database implements feature flag storage on SQLite and PostgreSQL.
package database

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"regexp"
	"strings"
	"time"

	"github.com/jackc/pgx/v5/pgtype"

	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/core/featureflags"
	"github.com/molecule-dev/molecule/go/internal/uuid"
)

// DefaultTable keeps service-level definitions separate from flags owned and
// administered through the feature-flag HTTP resource. A legacy installation
// can explicitly select its existing provider table.
const DefaultTable = "feature_flag_definitions"

// LegacyTable is the table name used by the TypeScript provider. Its schema
// differs from the admin HTTP resource, which also uses that table name.
const LegacyTable = "feature_flags"

const columns = `"name", "enabled", "description", "rules", "percentage", "created_at", "updated_at"`

var tableName = regexp.MustCompile(`^[a-zA-Z_][a-zA-Z0-9_]{0,62}$`)

type Config struct {
	Table string
	Clock func() time.Time
}

type Provider struct {
	db                database.Pool
	store             database.DataStore
	table             string
	clock             func() time.Time
	integerEnabled    bool
	integerPercentage bool
}

var _ featureflags.Provider = (*Provider)(nil)

// Open initializes the provider schema. The caller retains ownership of pool.
func Open(ctx context.Context, pool database.Pool, config Config) (*Provider, error) {
	stores, ok := pool.(database.Stores)
	if !ok {
		return nil, errors.New("featureflags: database data store required")
	}
	if config.Table == "" {
		config.Table = DefaultTable
	}
	if !tableName.MatchString(config.Table) {
		return nil, errors.New("featureflags: invalid feature flag table name")
	}
	if config.Clock == nil {
		config.Clock = time.Now
	}
	p := &Provider{db: pool, store: stores.DataStore(), table: config.Table, clock: config.Clock}
	quoted := `"` + p.table + `"`
	if _, err := pool.Exec(ctx, `CREATE TABLE IF NOT EXISTS `+quoted+` (
		"id" UUID PRIMARY KEY NOT NULL, "name" TEXT NOT NULL UNIQUE,
		"enabled" BOOLEAN NOT NULL, "description" TEXT, "rules" TEXT,
		"percentage" DOUBLE PRECISION CHECK ("percentage" BETWEEN 0 AND 100),
		"created_at" TIMESTAMPTZ NOT NULL, "updated_at" TIMESTAMPTZ NOT NULL
	)`); err != nil {
		return nil, fmt.Errorf("featureflags: initialize schema: %w", err)
	}
	// A site may already use the configured name for an incompatible table.
	qualified := "provider." + strings.ReplaceAll(columns, ", ", ", provider.")
	shape, err := pool.Query(ctx, `SELECT provider."id", `+qualified+` FROM `+quoted+` AS provider LIMIT 0`)
	if err != nil {
		return nil, fmt.Errorf("featureflags: validate schema: %w", err)
	}
	// Legacy PostgreSQL migrations may store the two numeric values as integers.
	for _, field := range shape.Fields {
		switch field.DataTypeID {
		case pgtype.Int2OID, pgtype.Int4OID, pgtype.Int8OID:
			p.integerEnabled = p.integerEnabled || field.Name == "enabled"
			p.integerPercentage = p.integerPercentage || field.Name == "percentage"
		}
	}
	return p, nil
}

func (p *Provider) IsEnabled(ctx context.Context, name string, evaluation *featureflags.Context) (bool, error) {
	flag, err := p.GetFlag(ctx, name)
	if err != nil || flag == nil {
		return false, err
	}
	return featureflags.Evaluate(flag.Definition, evaluation), nil
}

func (p *Provider) GetFlag(ctx context.Context, name string) (*featureflags.Flag, error) {
	row, err := p.store.FindOne(ctx, p.table, filter(name))
	if err != nil || row == nil {
		return nil, err
	}
	flag, err := decode(row)
	return &flag, err
}

func (p *Provider) SetFlag(ctx context.Context, flag featureflags.Definition) (featureflags.Flag, error) {
	if flag.Name == "" {
		return featureflags.Flag{}, errors.New("featureflags: flag name is required")
	}
	if flag.Percentage != nil && (math.IsNaN(*flag.Percentage) || *flag.Percentage < 0 || *flag.Percentage > 100) {
		return featureflags.Flag{}, errors.New("featureflags: rollout must be between 0 and 100")
	}
	var enabled any = flag.Enabled
	if p.integerEnabled {
		enabled = int64(0)
		if flag.Enabled {
			enabled = int64(1)
		}
	}
	var percentage any = flag.Percentage
	if p.integerPercentage && flag.Percentage != nil {
		if math.Trunc(*flag.Percentage) != *flag.Percentage {
			return featureflags.Flag{}, errors.New("featureflags: this table requires a whole rollout percentage")
		}
		percentage = int64(*flag.Percentage)
	}
	var rules any
	if flag.Rules != nil {
		value, err := json.Marshal(flag.Rules)
		if err != nil {
			return featureflags.Flag{}, errors.New("featureflags: rules must contain JSON values")
		}
		rules = string(value)
	}
	now := p.clock().UTC().Truncate(time.Millisecond)
	rows, err := p.db.Query(ctx, `INSERT INTO "`+p.table+`" ("id", `+columns+`)
		VALUES ($1, $2, $3, $4, $5, $6, $7, $7)
		ON CONFLICT ("name") DO UPDATE SET "enabled"=excluded."enabled", "description"=excluded."description",
		"rules"=excluded."rules", "percentage"=excluded."percentage", "updated_at"=excluded."updated_at"
		RETURNING `+columns, uuid.New(), flag.Name, enabled, flag.Description, rules, percentage, now.Format(time.RFC3339Nano))
	if err != nil {
		return featureflags.Flag{}, err
	}
	if len(rows.Values) != 1 {
		return featureflags.Flag{}, errors.New("featureflags: upsert returned no flag")
	}
	row := make(database.Record, len(rows.Fields))
	for i, field := range rows.Fields {
		row[field.Name] = rows.Values[0][i]
	}
	return decode(row)
}

func (p *Provider) GetAllFlags(ctx context.Context) ([]featureflags.Flag, error) {
	return p.find(ctx, database.FindOptions{Order: []database.Order{{Field: "name"}}})
}

func (p *Provider) DeleteFlag(ctx context.Context, name string) error {
	result, err := p.store.DeleteMany(ctx, p.table, filter(name))
	if err == nil && result.Affected == 0 {
		return featureflags.ErrNotFound
	}
	return err
}

func (p *Provider) EvaluateForUser(ctx context.Context, userID string, names []string) (map[string]bool, error) {
	options := database.FindOptions{}
	if len(names) != 0 {
		options.Where = []database.Condition{{Field: "name", Operator: database.In, Value: names}}
	}
	flags, err := p.find(ctx, options)
	if err != nil {
		return nil, err
	}
	result := make(map[string]bool, len(flags))
	target := featureflags.Context{UserID: userID}
	for _, flag := range flags {
		result[flag.Name] = featureflags.Evaluate(flag.Definition, &target)
	}
	return result, nil
}

func (p *Provider) find(ctx context.Context, options database.FindOptions) ([]featureflags.Flag, error) {
	rows, err := p.store.FindMany(ctx, p.table, options)
	if err != nil {
		return nil, err
	}
	flags := make([]featureflags.Flag, 0, len(rows))
	for _, row := range rows {
		flag, err := decode(row)
		if err != nil {
			return nil, err
		}
		flags = append(flags, flag)
	}
	return flags, nil
}

func filter(name string) []database.Condition {
	return []database.Condition{{Field: "name", Operator: database.Equal, Value: name}}
}

func decode(row database.Record) (featureflags.Flag, error) {
	var flag featureflags.Flag
	flag.Name, _ = row["name"].(string)
	switch value := row["enabled"].(type) {
	case bool:
		flag.Enabled = value
	case int16:
		flag.Enabled = value != 0
	case int32:
		flag.Enabled = value != 0
	case int64:
		flag.Enabled = value != 0
	}
	if value, ok := row["description"].(string); ok {
		flag.Description = &value
	}
	switch value := row["percentage"].(type) {
	case float64:
		flag.Percentage = &value
	case float32:
		percentage := float64(value)
		flag.Percentage = &percentage
	case int16:
		percentage := float64(value)
		flag.Percentage = &percentage
	case int32:
		percentage := float64(value)
		flag.Percentage = &percentage
	case int64:
		percentage := float64(value)
		flag.Percentage = &percentage
	}
	if rules, ok := row["rules"].(string); ok {
		if err := json.Unmarshal([]byte(rules), &flag.Rules); err != nil {
			return flag, errors.New("featureflags: invalid persisted targeting rules")
		}
	}
	flag.CreatedAt = timestamp(row["created_at"])
	flag.UpdatedAt = timestamp(row["updated_at"])
	return flag, nil
}

func timestamp(value any) time.Time {
	switch value := value.(type) {
	case time.Time:
		return value.UTC()
	case string:
		date, _ := time.Parse(time.RFC3339Nano, value)
		return date.UTC()
	default:
		return time.Time{}
	}
}
