// Package database persists an audit trail in an abstract Molecule data store.
package database

import (
	"context"
	"encoding/json"
	"errors"
	"math"
	"regexp"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/audit/internal/auditwire"
	"github.com/molecule-dev/molecule/go/core/audit"
	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/internal/resourcewire"
)

const DefaultTable = "audit_log"

var identifierPattern = regexp.MustCompile(`^[A-Za-z_][A-Za-z0-9_]{0,46}$`)

type Config struct {
	Store     database.DataStore
	TableName string
	Clock     func() time.Time
}

type Provider struct {
	store database.DataStore
	table string
	clock func() time.Time
}

var _ audit.Provider = (*Provider)(nil)

func New(config Config) (*Provider, error) {
	if config.TableName == "" {
		config.TableName = DefaultTable
	}
	if config.Store == nil || !identifierPattern.MatchString(config.TableName) {
		return nil, errors.New("audit database: valid data store and table are required")
	}
	if config.Clock == nil {
		config.Clock = time.Now
	}
	return &Provider{config.Store, config.TableName, config.Clock}, nil
}

// Migration returns the audit schema for PostgreSQL and SQLite. Applications
// apply it at startup or through their normal migration mechanism.
func (p *Provider) Migration() []string {
	table := `"` + p.table + `"`
	result := []string{`CREATE TABLE IF NOT EXISTS ` + table + ` (
		"id" UUID PRIMARY KEY NOT NULL, "actor" TEXT NOT NULL, "action" TEXT NOT NULL, "resource" TEXT NOT NULL,
		"resource_id" TEXT, "details" TEXT, "ip" TEXT, "user_agent" TEXT, "timestamp" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
	)`}
	for _, column := range []string{"actor", "action", "resource", "timestamp"} {
		result = append(result, `CREATE INDEX IF NOT EXISTS "`+p.table+`_`+column+`_index" ON `+table+` ("`+column+`")`)
	}
	return result
}

func (p *Provider) Log(ctx context.Context, input audit.Entry) error {
	record, err := auditwire.NewRecord(input, p.clock())
	if err != nil {
		return err
	}
	details, err := resourcewire.JSONText(record.Details, record.Details == nil)
	if err != nil {
		return err
	}
	_, err = p.store.Create(ctx, p.table, database.Record{"id": record.ID, "actor": record.Actor, "action": record.Action, "resource": record.Resource,
		"resource_id": record.ResourceID, "details": details, "ip": record.IP, "user_agent": record.UserAgent, "timestamp": record.Timestamp})
	return err
}

func filters(query audit.Query) []database.Condition {
	where := make([]database.Condition, 0, 6)
	for _, item := range []struct{ key, value string }{
		{"actor", query.Actor}, {"action", query.Action}, {"resource", query.Resource}, {"resource_id", query.ResourceID},
	} {
		if item.value != "" {
			where = append(where, database.Condition{Field: item.key, Operator: database.Equal, Value: item.value})
		}
	}
	if !query.StartDate.IsZero() {
		where = append(where, database.Condition{Field: "timestamp", Operator: database.AtLeast, Value: query.StartDate.UTC(), Chronological: true})
	}
	if !query.EndDate.IsZero() {
		where = append(where, database.Condition{Field: "timestamp", Operator: database.AtMost, Value: query.EndDate.UTC(), Chronological: true})
	}
	return where
}

func (p *Provider) find(ctx context.Context, where []database.Condition, limit *int, offset int) ([]audit.Record, error) {
	rows, err := p.store.FindMany(ctx, p.table, database.FindOptions{Where: where,
		Order: []database.Order{{Field: "timestamp", Descending: true, Chronological: true}, {Field: "id"}}, Limit: limit, Offset: offset})
	if err != nil {
		return nil, err
	}
	result := make([]audit.Record, 0, len(rows))
	for _, row := range rows {
		timestamp, err := time.Parse(time.RFC3339Nano, resourcewire.Time(row["timestamp"]))
		if err != nil {
			return nil, errors.New("audit database: invalid stored timestamp")
		}
		details, err := resourcewire.DecodeJSON[map[string]json.RawMessage](row["details"])
		if err != nil {
			return nil, err
		}
		actor, _ := row["actor"].(string)
		action, _ := row["action"].(string)
		resource, _ := row["resource"].(string)
		result = append(result, audit.Record{ID: resourcewire.ID(row["id"]), Timestamp: timestamp, Entry: audit.Entry{
			Actor: actor, Action: action, Resource: resource, ResourceID: resourcewire.OptionalString(row["resource_id"]),
			Details: details, IP: resourcewire.OptionalString(row["ip"]), UserAgent: resourcewire.OptionalString(row["user_agent"]),
		}})
	}
	return result, nil
}

func (p *Provider) Query(ctx context.Context, query audit.Query) (audit.Page, error) {
	query = auditwire.Normalize(query)
	where := filters(query)
	total, err := p.store.Count(ctx, p.table, where)
	if err != nil {
		return audit.Page{}, err
	}
	page, exists := auditwire.Page(query, total)
	if exists && query.Page-1 <= math.MaxInt/query.PerPage {
		page.Data, err = p.find(ctx, where, &query.PerPage, (query.Page-1)*query.PerPage)
	}
	return page, err
}

func (p *Provider) Export(ctx context.Context, query audit.Query, format audit.Format) ([]byte, error) {
	rows, err := p.find(ctx, filters(query), nil, 0)
	if err != nil {
		return nil, err
	}
	return auditwire.Export(rows, format)
}
