// Package versionhistory stores append-only parent-authorized resource snapshots.
package versionhistory

import (
	"context"
	"encoding/json"
	"errors"
	"strconv"
	"time"
	"unicode/utf16"

	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/core/permissions"
	"github.com/molecule-dev/molecule/go/internal/resourcewire"
	"github.com/molecule-dev/molecule/go/internal/uuid"
)

const Category = "version-history"
const table = "versions"

var ErrNotFound = errors.New("version history: version not found")
var ErrInvalidSnapshot = errors.New("version history: invalid snapshot")
var ErrInvalidReason = errors.New("version history: invalid reason")
var ErrInvalidResolver = errors.New("version history: invalid ownership resolver")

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
	owners resourcewire.OwnerRegistry
	clock  func() time.Time
}

func New(store database.DataStore, owners map[string]OwnerResolver, clock func() time.Time) *Service {
	if clock == nil {
		clock = time.Now
	}
	return &Service{store: store, owners: resourcewire.NewOwnerRegistry(owners), clock: clock}
}

func (s *Service) SetOwnerResolver(resourceType string, resolver OwnerResolver) error {
	if !s.owners.Set(resourceType, resolver) {
		return ErrInvalidResolver
	}
	return nil
}

func (s *Service) GetOwnerResolver(resourceType string) (OwnerResolver, bool) {
	return s.owners.Get(resourceType)
}

func (s *Service) RemoveOwnerResolver(resourceType string) bool {
	return s.owners.Remove(resourceType)
}

func (s *Service) ClearOwnerResolvers() { s.owners.Clear() }

// Resource binds all subsequent operations to one authorized parent.
type Resource struct {
	service  *Service
	parent   OwnerContext
	provider permissions.Provider
}

func (s *Service) ForResource(ctx context.Context, parent OwnerContext) (*Resource, error) {
	return s.forResource(ctx, parent, nil)
}

func (s *Service) forResource(ctx context.Context, parent OwnerContext, provider permissions.Provider) (*Resource, error) {
	resource := &Resource{service: s, parent: parent, provider: provider}
	if !resource.authorized(ctx) {
		return nil, ErrNotFound
	}
	return resource, nil
}

func (s *Service) ByID(ctx context.Context, actor, id string) (Version, error) {
	return s.ForActor(actor, nil).ByID(ctx, id)
}

func (access Access) ByID(ctx context.Context, id string) (Version, error) {
	if access.service == nil || access.actor == "" || !uuid.Valid(id) {
		return Version{}, ErrNotFound
	}
	record, err := access.service.first(ctx, []database.Condition{equal("id", id)}, nil)
	if err != nil {
		return Version{}, err
	}
	_, err = access.ForResource(ctx, record.ResourceType, record.ResourceID)
	if err != nil {
		return Version{}, err
	}
	return record, nil
}

func (s *Service) Compare(ctx context.Context, actor, leftID, rightID string) (Comparison, error) {
	return s.ForActor(actor, nil).Compare(ctx, leftID, rightID)
}

func (access Access) Compare(ctx context.Context, leftID, rightID string) (Comparison, error) {
	left, err := access.ByID(ctx, leftID)
	if err != nil {
		return Comparison{}, err
	}
	right, err := access.ByID(ctx, rightID)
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
	return s.ForActor(actor, nil).Restore(ctx, id, reason)
}

func (access Access) Restore(ctx context.Context, id string, reason *string) (Version, error) {
	record, err := access.ByID(ctx, id)
	if err != nil {
		return Version{}, err
	}
	if reason == nil {
		message := "Restored from version " + strconv.FormatInt(record.Number, 10)
		reason = &message
	}
	resource := Resource{service: access.service, provider: access.provider,
		parent: OwnerContext{UserID: access.actor, ResourceType: record.ResourceType, ResourceID: record.ResourceID}}
	return resource.Append(ctx, record.Snapshot, reason)
}

func (r *Resource) Append(ctx context.Context, snapshot json.RawMessage, reason *string) (Version, error) {
	if !r.authorized(ctx) {
		return Version{}, ErrNotFound
	}
	actor := r.parent.UserID
	return r.service.append(ctx, r.parent.ResourceType, r.parent.ResourceID, &actor, snapshot, reason)
}

// RecordSystemSnapshot records work done by the application itself with a null author.
// Request handlers use ForActor and Append to enforce parent ownership and record the session user.
func (s *Service) RecordSystemSnapshot(ctx context.Context, resourceType, resourceID string, snapshot json.RawMessage, reason *string) (Version, error) {
	if !resourcewire.ReferenceSegment(resourceType) || !resourcewire.ReferenceSegment(resourceID) {
		return Version{}, ErrNotFound
	}
	return s.append(ctx, resourceType, resourceID, nil, snapshot, reason)
}

func (s *Service) append(ctx context.Context, resourceType, resourceID string, actor *string, snapshot json.RawMessage, reason *string) (Version, error) {
	var value any
	if json.Unmarshal(snapshot, &value) != nil {
		return Version{}, ErrInvalidSnapshot
	}
	if reason != nil && len(utf16.Encode([]rune(*reason))) > 2000 {
		return Version{}, ErrInvalidReason
	}
	scope := []database.Condition{equal("resourceType", resourceType), equal("resourceId", resourceID)}
	for range 24 {
		previous, err := s.first(ctx, scope, []database.Order{{Field: "version", Descending: true}})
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
		result, err := s.store.Create(ctx, table, database.Record{"id": uuid.New(), "resourceType": resourceType,
			"resourceId": resourceID, "version": previous.Number + 1, "userId": actor,
			"snapshot": string(snapshot), "changes": changes, "reason": reason, "createdAt": s.clock().UTC(),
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
	if !r.authorized(ctx) {
		return Version{}, ErrNotFound
	}
	return r.service.first(ctx, append(r.scope(), equal("version", number)), nil)
}

func (r *Resource) Count(ctx context.Context) (int64, error) {
	if !r.authorized(ctx) {
		return 0, ErrNotFound
	}
	return r.service.store.Count(ctx, table, r.scope())
}

func (r *Resource) List(ctx context.Context, limit, offset int) (Page, error) {
	if !r.authorized(ctx) {
		return Page{}, ErrNotFound
	}
	if limit == 0 {
		limit = 20
	}
	limit = min(500, max(1, limit))
	rows, err := r.service.store.FindMany(ctx, table, database.FindOptions{Select: columns, AsText: []string{"snapshot", "changes"},
		Where: r.scope(), Order: []database.Order{{Field: "version", Descending: true}}, Limit: &limit, Offset: max(0, offset),
	})
	if err != nil {
		return Page{}, err
	}
	total, err := r.service.store.Count(ctx, table, r.scope())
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

// Latest returns the highest version for this parent.
func (r *Resource) Latest(ctx context.Context) (Version, error) {
	if !r.authorized(ctx) {
		return Version{}, ErrNotFound
	}
	return r.service.first(ctx, r.scope(), []database.Order{{Field: "version", Descending: true}})
}

// Delete removes this parent's history when the current actor is still authorized.
func (r *Resource) Delete(ctx context.Context) (int64, error) {
	if !r.authorized(ctx) {
		return 0, ErrNotFound
	}
	result, err := r.service.store.DeleteMany(ctx, table, r.scope())
	return result.Affected, err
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
