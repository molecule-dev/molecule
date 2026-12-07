// Package versionhistory stores append-only parent-authorized resource snapshots.
package versionhistory

import (
	"context"
	"encoding/json"
	"errors"
	"maps"
	"strconv"
	"time"
	"unicode/utf16"

	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/internal/resourcewire"
	"github.com/molecule-dev/molecule/go/internal/uuid"
)

const table = "versions"

var ErrNotFound = errors.New("version history: version not found")
var ErrInvalidSnapshot = errors.New("version history: invalid snapshot")
var ErrInvalidReason = errors.New("version history: invalid reason")

var columns = []string{"id", "resourceType", "resourceId", "version", "userId", "snapshot", "changes", "reason", "createdAt"}

type OwnerContext = resourcewire.OwnerContext
type OwnerResolver = resourcewire.OwnerResolver

type Version struct {
	ID           string          `json:"id"`
	ResourceType string          `json:"resourceType"`
	ResourceID   string          `json:"resourceId"`
	Number       int64           `json:"version"`
	UserID       *string         `json:"userId"`
	Snapshot     json.RawMessage `json:"snapshot"`
	Changes      json.RawMessage `json:"changes"`
	Reason       *string         `json:"reason"`
	CreatedAt    string          `json:"createdAt"`
}

type Page struct {
	Data   []Version `json:"data"`
	Total  int64     `json:"total"`
	Limit  int       `json:"limit"`
	Offset int       `json:"offset"`
}

type Comparison struct {
	From    Version `json:"from"`
	To      Version `json:"to"`
	Changes Changes `json:"changes"`
}

type Service struct {
	store  database.DataStore
	owners map[string]OwnerResolver
	clock  func() time.Time
}

func New(store database.DataStore, owners map[string]OwnerResolver, clock func() time.Time) *Service {
	if clock == nil {
		clock = time.Now
	}
	return &Service{store: store, owners: maps.Clone(owners), clock: clock}
}

// Resource binds all subsequent operations to one authorized parent.
type Resource struct {
	service *Service
	parent  OwnerContext
}

func (s *Service) ForResource(ctx context.Context, parent OwnerContext) (*Resource, error) {
	if !resourcewire.Authorized(ctx, s.owners[parent.ResourceType], parent) {
		return nil, ErrNotFound
	}
	return &Resource{service: s, parent: parent}, nil
}

func (s *Service) ByID(ctx context.Context, actor, id string) (Version, error) {
	if actor == "" || !uuid.Valid(id) {
		return Version{}, ErrNotFound
	}
	record, err := s.first(ctx, []database.Condition{equal("id", id)}, nil)
	if err != nil {
		return Version{}, err
	}
	_, err = s.ForResource(ctx, OwnerContext{UserID: actor, ResourceType: record.ResourceType, ResourceID: record.ResourceID})
	if err != nil {
		return Version{}, err
	}
	return record, nil
}

func (s *Service) Compare(ctx context.Context, actor, leftID, rightID string) (Comparison, error) {
	left, err := s.ByID(ctx, actor, leftID)
	if err != nil {
		return Comparison{}, err
	}
	right, err := s.ByID(ctx, actor, rightID)
	if err != nil {
		return Comparison{}, err
	}
	if left.ResourceType != right.ResourceType || left.ResourceID != right.ResourceID {
		return Comparison{}, ErrNotFound
	}
	if left.Number > right.Number {
		left, right = right, left
	}
	changes, err := Diff(left.Snapshot, right.Snapshot)
	return Comparison{From: left, To: right, Changes: changes}, err
}

func (s *Service) Restore(ctx context.Context, actor, id string, reason *string) (Version, error) {
	record, err := s.ByID(ctx, actor, id)
	if err != nil {
		return Version{}, err
	}
	if reason == nil {
		message := "Restored from version " + strconv.FormatInt(record.Number, 10)
		reason = &message
	}
	resource := Resource{service: s, parent: OwnerContext{UserID: actor, ResourceType: record.ResourceType, ResourceID: record.ResourceID}}
	return resource.Append(ctx, record.Snapshot, reason)
}

func (r *Resource) Append(ctx context.Context, snapshot json.RawMessage, reason *string) (Version, error) {
	if r == nil || r.service == nil {
		return Version{}, ErrNotFound
	}
	var value any
	if json.Unmarshal(snapshot, &value) != nil {
		return Version{}, ErrInvalidSnapshot
	}
	if reason != nil && len(utf16.Encode([]rune(*reason))) > 2000 {
		return Version{}, ErrInvalidReason
	}
	for range 24 {
		previous, err := r.service.first(ctx, r.scope(), []database.Order{{Field: "version", Descending: true}})
		if err != nil && !errors.Is(err, ErrNotFound) {
			return Version{}, err
		}
		var changes any
		if previous.Number != 0 {
			diff, err := Diff(previous.Snapshot, snapshot)
			if err != nil {
				return Version{}, err
			}
			encoded, err := json.Marshal(diff)
			if err != nil {
				return Version{}, err
			}
			changes = string(encoded)
		}
		result, err := r.service.store.Create(ctx, table, database.Record{"id": uuid.New(), "resourceType": r.parent.ResourceType,
			"resourceId": r.parent.ResourceID, "version": previous.Number + 1, "userId": r.parent.UserID,
			"snapshot": string(snapshot), "changes": changes, "reason": reason, "createdAt": r.service.clock().UTC(),
		})
		if err == nil {
			if result.Data == nil {
				return Version{}, errors.New("version history: database returned no version")
			}
			result.Data["snapshot"], result.Data["changes"] = string(snapshot), changes
			return decode(result.Data)
		}
		var conflict *database.UniqueViolation
		if !errors.As(err, &conflict) {
			return Version{}, err
		}
	}
	return Version{}, errors.New("version history: concurrent version allocation could not be completed")
}

func (r *Resource) ByNumber(ctx context.Context, number int64) (Version, error) {
	if r == nil || r.service == nil {
		return Version{}, ErrNotFound
	}
	return r.service.first(ctx, append(r.scope(), equal("version", number)), nil)
}

func (r *Resource) Count(ctx context.Context) (int64, error) {
	if r == nil || r.service == nil {
		return 0, ErrNotFound
	}
	return r.service.store.Count(ctx, table, r.scope())
}

func (r *Resource) List(ctx context.Context, limit, offset int) (Page, error) {
	if r == nil || r.service == nil {
		return Page{}, ErrNotFound
	}
	if limit == 0 {
		limit = 20
	}
	limit, offset = min(100, max(1, limit)), max(0, offset)
	rows, err := r.service.store.FindMany(ctx, table, database.FindOptions{Select: columns, AsText: []string{"snapshot", "changes"},
		Where: r.scope(), Order: []database.Order{{Field: "version", Descending: true}}, Limit: &limit, Offset: offset,
	})
	if err != nil {
		return Page{}, err
	}
	total, err := r.Count(ctx)
	if err != nil {
		return Page{}, err
	}
	page := Page{Data: make([]Version, 0, len(rows)), Total: total, Limit: limit, Offset: offset}
	for _, row := range rows {
		version, err := decode(row)
		if err != nil {
			return Page{}, err
		}
		page.Data = append(page.Data, version)
	}
	return page, nil
}

func (r *Resource) scope() []database.Condition {
	return []database.Condition{equal("resourceType", r.parent.ResourceType), equal("resourceId", r.parent.ResourceID)}
}

func (s *Service) first(ctx context.Context, where []database.Condition, order []database.Order) (Version, error) {
	limit := 1
	rows, err := s.store.FindMany(ctx, table, database.FindOptions{Select: columns, AsText: []string{"snapshot", "changes"},
		Where: where, Order: order, Limit: &limit,
	})
	if err != nil {
		return Version{}, err
	}
	if len(rows) == 0 {
		return Version{}, ErrNotFound
	}
	return decode(rows[0])
}

func equal(field string, value any) database.Condition {
	return database.Condition{Field: field, Operator: database.Equal, Value: value}
}

func decode(row database.Record) (Version, error) {
	var result Version
	result.ID = resourcewire.ID(row["id"])
	result.UserID = resourcewire.OptionalID(row["userId"])
	result.ResourceType, _ = row["resourceType"].(string)
	result.ResourceID, _ = row["resourceId"].(string)
	result.Reason = resourcewire.OptionalString(row["reason"])
	result.CreatedAt = resourcewire.Time(row["createdAt"])
	switch value := row["version"].(type) {
	case int64:
		result.Number = value
	case int32:
		result.Number = int64(value)
	}
	if result.ID == "" || result.Number < 1 {
		return Version{}, errors.New("version history: invalid stored version")
	}
	var err error
	if result.Snapshot, err = resourcewire.RawJSON(row["snapshot"]); err != nil {
		return Version{}, err
	}
	if row["changes"] != nil {
		if result.Changes, err = resourcewire.RawJSON(row["changes"]); err != nil {
			return Version{}, err
		}
	}
	return result, nil
}
