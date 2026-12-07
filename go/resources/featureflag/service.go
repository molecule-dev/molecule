// Package featureflag stores user-owned flag definitions and targeting rules.
package featureflag

import (
	"context"
	"encoding/json"
	"errors"
	"maps"
	"time"

	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/internal/resourcewire"
	"github.com/molecule-dev/molecule/go/internal/uuid"
)

const flags = "feature_flags"
const rules = "feature_flag_targeting_rules"

var ErrFlagNotFound = errors.New("featureflag: flag not found")
var ErrRuleNotFound = errors.New("featureflag: targeting rule not found")

// Service scopes flag and targeting-rule operations to the authenticated owner.
type Service struct {
	store database.DataStore
	clock func() time.Time
}

func New(store database.DataStore, clock func() time.Time) *Service {
	if clock == nil {
		clock = time.Now
	}
	return &Service{store: store, clock: clock}
}

// Page renders an owner-scoped list and its independent total.
type Page struct {
	Data  []database.Record `json:"data"`
	Total int64             `json:"total"`
	Page  int               `json:"page"`
	Limit int               `json:"limit"`
}

func (s *Service) List(ctx context.Context, userID string, options ListOptions) (Page, error) {
	page := options.Page
	if page == 0 {
		page = 1
	}
	limit := options.Limit
	if limit == 0 {
		limit = 50
	}
	where := []database.Condition{equal("user_id", userID)}
	for _, field := range []struct{ key, value string }{
		{"project_id", options.ProjectID}, {"environment", options.Environment}, {"state", options.State},
	} {
		if field.value != "" {
			where = append(where, equal(field.key, field.value))
		}
	}
	data, err := s.store.FindMany(ctx, flags, database.FindOptions{Where: where, Limit: &limit, Offset: (page - 1) * limit,
		Order: []database.Order{{Field: "updated_at", Descending: true}, {Field: "created_at", Descending: true}, {Field: "id"}},
	})
	if err != nil {
		return Page{}, err
	}
	total, err := s.store.Count(ctx, flags, where)
	if err != nil {
		return Page{}, err
	}
	return Page{Data: wireRows(data, false), Total: total, Page: page, Limit: limit}, nil
}

func (s *Service) Get(ctx context.Context, userID, id string) (database.Record, error) {
	if id == "" {
		return nil, ErrFlagNotFound
	}
	row, err := s.store.FindOne(ctx, flags, owned(userID, id))
	if err != nil {
		return nil, err
	}
	if row == nil {
		return nil, ErrFlagNotFound
	}
	return wire(row, false), nil
}

func (s *Service) Create(ctx context.Context, userID string, input CreateInput) (database.Record, error) {
	now := s.clock().UTC()
	values := database.Record{
		"id": uuid.New(), "user_id": userID, "flag_type": "boolean", "default_value": "false",
		"rollout_percentage": 0, "is_enabled": false, "state": "off",
		"environment": "production", "stale_days": 30, "created_at": now, "updated_at": now,
	}
	maps.Copy(values, input.fields)
	if values["default_value"] == "null" {
		values["default_value"] = "false"
	}
	created, err := s.store.Create(ctx, flags, values)
	if err != nil {
		return nil, err
	}
	return wire(created.Data, false), nil
}

func (s *Service) Update(ctx context.Context, userID, id string, input UpdateInput) (database.Record, error) {
	current, err := s.Get(ctx, userID, id)
	if err != nil || len(input.fields) == 0 {
		return current, err
	}
	// Ownership is immutable and IDs are allocated by the service.
	values := maps.Clone(input.fields)
	values["updated_at"] = s.clock().UTC()
	updated, err := s.store.UpdateByID(ctx, flags, id, values)
	if err != nil {
		return nil, err
	}
	if updated.Affected == 0 {
		return nil, ErrFlagNotFound
	}
	return wire(updated.Data, false), nil
}

func (s *Service) Delete(ctx context.Context, userID, id string) error {
	if id == "" {
		return ErrFlagNotFound
	}
	result, err := s.store.DeleteMany(ctx, flags, owned(userID, id))
	if err == nil && result.Affected == 0 {
		return ErrFlagNotFound
	}
	return err
}

func (s *Service) ListRules(ctx context.Context, userID, flagID string) ([]database.Record, error) {
	if _, err := s.Get(ctx, userID, flagID); err != nil {
		return nil, err
	}
	rows, err := s.store.FindMany(ctx, rules, database.FindOptions{Where: []database.Condition{equal("flag_id", flagID)},
		Order: []database.Order{{Field: "priority"}, {Field: "created_at"}, {Field: "id"}},
	})
	if err != nil {
		return nil, err
	}
	return wireRows(rows, true), nil
}

func (s *Service) AddRule(ctx context.Context, userID, flagID string, input RuleInput) (database.Record, error) {
	if _, err := s.Get(ctx, userID, flagID); err != nil {
		return nil, err
	}
	values := database.Record{"id": uuid.New(), "flag_id": flagID, "priority": 100, "created_at": s.clock().UTC()}
	maps.Copy(values, input.fields)
	for _, attribute := range []string{"value", "serve_value"} {
		if values[attribute] == "null" {
			values[attribute] = nil
		}
	}
	created, err := s.store.Create(ctx, rules, values)
	if err != nil {
		return nil, err
	}
	return wire(created.Data, true), nil
}

func (s *Service) DeleteRule(ctx context.Context, userID, flagID, ruleID string) error {
	if _, err := s.Get(ctx, userID, flagID); err != nil {
		if errors.Is(err, ErrFlagNotFound) {
			return ErrRuleNotFound
		}
		return err
	}
	result, err := s.store.DeleteMany(ctx, rules, []database.Condition{equal("flag_id", flagID), equal("id", ruleID)})
	if err == nil && result.Affected == 0 {
		return ErrRuleNotFound
	}
	return err
}

func owned(userID, id string) []database.Condition {
	return []database.Condition{equal("user_id", userID), equal("id", id)}
}

func equal(field, value string) database.Condition {
	return database.Condition{Field: field, Operator: database.Equal, Value: value}
}

func wireRows(rows []database.Record, isRule bool) []database.Record {
	result := make([]database.Record, 0, len(rows))
	for _, row := range rows {
		result = append(result, wire(row, isRule))
	}
	return result
}

func wire(row database.Record, isRule bool) database.Record {
	if isRule {
		return database.Record{"id": resourcewire.ID(row["id"]), "flag_id": resourcewire.ID(row["flag_id"]),
			"attribute": row["attribute"], "operator": row["operator"], "priority": row["priority"],
			"description": row["description"], "value": jsonValue(row["value"]), "serve_value": jsonValue(row["serve_value"]),
			"created_at": resourcewire.Time(row["created_at"]),
		}
	}
	projectID := any(nil)
	if row["project_id"] != nil {
		projectID = resourcewire.ID(row["project_id"])
	}
	enabled := row["is_enabled"]
	if number, ok := enabled.(int64); ok {
		enabled = number != 0
	}
	return database.Record{"id": resourcewire.ID(row["id"]), "user_id": resourcewire.ID(row["user_id"]), "project_id": projectID,
		"key": row["key"], "name": row["name"], "description": row["description"], "flag_type": row["flag_type"],
		"default_value": jsonValue(row["default_value"]), "rollout_percentage": row["rollout_percentage"], "is_enabled": enabled,
		"state": row["state"], "environment": row["environment"], "stale_days": row["stale_days"],
		"created_at": resourcewire.Time(row["created_at"]), "updated_at": resourcewire.Time(row["updated_at"]),
	}
}

func jsonValue(value any) any {
	if raw, ok := value.(string); ok {
		return json.RawMessage(raw)
	}
	return value
}
