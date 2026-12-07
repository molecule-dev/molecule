// Package trash stores owner-scoped snapshots with atomic restore and purge.
package trash

import (
	"context"
	"encoding/json"
	"errors"
	"maps"
	"time"
	"unicode/utf16"

	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/internal/resourcewire"
	"github.com/molecule-dev/molecule/go/internal/uuid"
)

const table = "trashedItems"

var (
	ErrNotFound      = errors.New("trash: item not found")
	ErrResolved      = errors.New("trash: item has already been resolved")
	ErrNoRestore     = errors.New("trash: no restore handler")
	ErrInvalidData   = errors.New("trash: invalid snapshot")
	ErrInvalidReason = errors.New("trash: invalid reason")
	ErrInvalidTTL    = errors.New("trash: invalid retention window")
)

var columns = []string{"id", "resourceType", "resourceId", "userId", "snapshot", "reason",
	"trashedAt", "expiresAt", "restoredAt", "restoredBy", "purgedAt"}

type OwnerContext = resourcewire.OwnerContext
type OwnerResolver = resourcewire.OwnerResolver

// RestoreCallback rebuilds a parent with the supplied transactional store.
// Use the item's resource ID and owner as the authoritative identity and
// validate its snapshot as user input. Returning an error rolls back writes.
type RestoreCallback func(context.Context, database.DataStore, TrashedItem) error

type TrashedItem struct {
	ID           string          `json:"id"`
	ResourceType string          `json:"resourceType"`
	ResourceID   string          `json:"resourceId"`
	UserID       *string         `json:"userId"`
	Snapshot     json.RawMessage `json:"snapshot"`
	Reason       *string         `json:"reason"`
	TrashedAt    string          `json:"trashedAt"`
	ExpiresAt    *string         `json:"expiresAt"`
	RestoredAt   *string         `json:"restoredAt"`
	RestoredBy   *string         `json:"restoredBy"`
	PurgedAt     *string         `json:"purgedAt"`
}

type Input struct {
	Snapshot  json.RawMessage
	Reason    *string
	TTLMillis *int64
}

type Options struct {
	ResourceType    string
	IncludeInactive bool
	Limit, Offset   int
}

type Page struct {
	Data   []TrashedItem `json:"data"`
	Total  int64         `json:"total"`
	Limit  int           `json:"limit"`
	Offset int           `json:"offset"`
}

type Service struct {
	store     database.TransactionalDataStore
	owners    map[string]OwnerResolver
	callbacks map[string]RestoreCallback
	clock     func() time.Time
}

func New(store database.TransactionalDataStore, owners map[string]OwnerResolver, callbacks map[string]RestoreCallback, clock func() time.Time) *Service {
	if clock == nil {
		clock = time.Now
	}
	return &Service{store: store, owners: maps.Clone(owners), callbacks: maps.Clone(callbacks), clock: clock}
}

// Create stores a snapshot after the registered parent resolver authorizes its actor.
func (s *Service) Create(ctx context.Context, parent OwnerContext, input Input) (TrashedItem, error) {
	if !resourcewire.Authorized(ctx, s.owners[parent.ResourceType], parent) {
		return TrashedItem{}, ErrNotFound
	}
	var value any
	if json.Unmarshal(input.Snapshot, &value) != nil {
		return TrashedItem{}, ErrInvalidData
	}
	if input.Reason != nil && len(utf16.Encode([]rune(*input.Reason))) > 2000 {
		return TrashedItem{}, ErrInvalidReason
	}
	now := s.clock().UTC()
	var expires any
	if input.TTLMillis != nil {
		// Avoid duration overflow and dates PostgreSQL or JavaScript cannot encode.
		if *input.TTLMillis < 1 || *input.TTLMillis > 8640000000000000-max(0, now.UnixMilli()) {
			return TrashedItem{}, ErrInvalidTTL
		}
		expires = time.UnixMilli(now.UnixMilli() + *input.TTLMillis).UTC()
	}
	result, err := s.store.Create(ctx, table, database.Record{"id": uuid.New(), "resourceType": parent.ResourceType,
		"resourceId": parent.ResourceID, "userId": parent.UserID, "snapshot": string(input.Snapshot), "reason": input.Reason,
		"trashedAt": now, "expiresAt": expires, "restoredAt": nil, "restoredBy": nil, "purgedAt": nil})
	if err != nil {
		return TrashedItem{}, err
	}
	if result.Data == nil {
		return TrashedItem{}, errors.New("trash: database returned no item")
	}
	result.Data["snapshot"] = string(input.Snapshot)
	return decode(result.Data)
}

func (s *Service) Read(ctx context.Context, owner, id string) (TrashedItem, error) {
	return read(ctx, s.store, owner, id)
}

func (s *Service) Count(ctx context.Context, owner string, options Options) (int64, error) {
	if !uuid.Valid(owner) {
		return 0, ErrNotFound
	}
	return s.store.Count(ctx, table, filter(owner, options))
}

func (s *Service) List(ctx context.Context, owner string, options Options) (Page, error) {
	if !uuid.Valid(owner) {
		return Page{}, ErrNotFound
	}
	limit, offset := options.Limit, max(0, options.Offset)
	if limit == 0 {
		limit = 20
	}
	limit = max(1, min(100, limit))
	where := filter(owner, options)
	rows, err := s.store.FindMany(ctx, table, database.FindOptions{Select: columns, AsText: []string{"snapshot"},
		Where: where, Order: []database.Order{{Field: "trashedAt", Descending: true}, {Field: "id"}}, Limit: &limit, Offset: offset,
	})
	if err != nil {
		return Page{}, err
	}
	total, err := s.store.Count(ctx, table, where)
	if err != nil {
		return Page{}, err
	}
	page := Page{Data: make([]TrashedItem, 0, len(rows)), Total: total, Limit: limit, Offset: offset}
	for _, row := range rows {
		item, err := decode(row)
		if err != nil {
			return Page{}, err
		}
		page.Data = append(page.Data, item)
	}
	return page, nil
}

func (s *Service) Restore(ctx context.Context, owner, id string) (TrashedItem, error) {
	var result TrashedItem
	err := s.store.WithinTransaction(ctx, func(ctx context.Context, tx database.DataStore) error {
		item, err := read(ctx, tx, owner, id)
		if err != nil {
			return err
		}
		if item.RestoredAt != nil || item.PurgedAt != nil {
			return ErrResolved
		}
		callback := s.callbacks[item.ResourceType]
		if callback == nil {
			return ErrNoRestore
		}
		now := s.clock().UTC()
		claimed, err := tx.UpdateMany(ctx, table, active(scope(owner, id)), database.Record{"restoredAt": now, "restoredBy": owner})
		if err != nil {
			return err
		}
		if claimed.Affected != 1 {
			return ErrResolved
		}
		if err = callback(ctx, tx, item); err != nil {
			return errors.New("trash: parent restoration failed")
		}
		result, err = read(ctx, tx, owner, id)
		return err
	})
	if err != nil {
		return TrashedItem{}, err
	}
	return result, nil
}

func (s *Service) Purge(ctx context.Context, owner, id string) (TrashedItem, error) {
	if !uuid.Valid(owner) || !uuid.Valid(id) {
		return TrashedItem{}, ErrNotFound
	}
	var result TrashedItem
	err := s.store.WithinTransaction(ctx, func(ctx context.Context, tx database.DataStore) error {
		condition := append(scope(owner, id), database.Condition{Field: "purgedAt", Operator: database.IsNull})
		updated, err := tx.UpdateMany(ctx, table, condition, database.Record{"purgedAt": s.clock().UTC()})
		if err != nil {
			return err
		}
		if updated.Affected != 1 {
			return ErrNotFound
		}
		result, err = read(ctx, tx, owner, id)
		return err
	})
	if err != nil {
		return TrashedItem{}, err
	}
	return result, nil
}

// PurgeExpired is a maintenance operation that soft-purges active expired rows.
func (s *Service) PurgeExpired(ctx context.Context, now time.Time) (int64, error) {
	where := active([]database.Condition{{Field: "expiresAt", Operator: database.AtMost, Value: now.UTC()}})
	result, err := s.store.UpdateMany(ctx, table, where, database.Record{"purgedAt": now.UTC()})
	return result.Affected, err
}

func read(ctx context.Context, store database.DataStore, owner, id string) (TrashedItem, error) {
	if !uuid.Valid(owner) || !uuid.Valid(id) {
		return TrashedItem{}, ErrNotFound
	}
	limit := 1
	rows, err := store.FindMany(ctx, table, database.FindOptions{Select: columns, AsText: []string{"snapshot"}, Where: scope(owner, id), Limit: &limit})
	if err != nil {
		return TrashedItem{}, err
	}
	if len(rows) == 0 {
		return TrashedItem{}, ErrNotFound
	}
	return decode(rows[0])
}

func scope(owner, id string) []database.Condition {
	return []database.Condition{{Field: "userId", Operator: database.Equal, Value: owner}, {Field: "id", Operator: database.Equal, Value: id}}
}

func filter(owner string, options Options) []database.Condition {
	where := []database.Condition{{Field: "userId", Operator: database.Equal, Value: owner}}
	if options.ResourceType != "" {
		where = append(where, database.Condition{Field: "resourceType", Operator: database.Equal, Value: options.ResourceType})
	}
	if !options.IncludeInactive {
		where = active(where)
	}
	return where
}

func active(where []database.Condition) []database.Condition {
	return append(where, database.Condition{Field: "restoredAt", Operator: database.IsNull},
		database.Condition{Field: "purgedAt", Operator: database.IsNull})
}

func decode(row database.Record) (TrashedItem, error) {
	result := TrashedItem{ID: resourcewire.ID(row["id"]), UserID: resourcewire.OptionalID(row["userId"]),
		TrashedAt: resourcewire.Time(row["trashedAt"]), ExpiresAt: resourcewire.OptionalTime(row["expiresAt"]),
		RestoredAt: resourcewire.OptionalTime(row["restoredAt"]), RestoredBy: resourcewire.OptionalID(row["restoredBy"]),
		PurgedAt: resourcewire.OptionalTime(row["purgedAt"]), Reason: resourcewire.OptionalString(row["reason"])}
	result.ResourceType, _ = row["resourceType"].(string)
	result.ResourceID, _ = row["resourceId"].(string)
	if result.ID == "" || result.TrashedAt == "" {
		return TrashedItem{}, errors.New("trash: invalid stored item")
	}
	snapshot, err := resourcewire.RawJSON(row["snapshot"])
	result.Snapshot = snapshot
	return result, err
}
