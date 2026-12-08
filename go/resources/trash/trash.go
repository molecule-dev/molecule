// Package trash stores owner-scoped snapshots with atomic restore and purge.
package trash

import (
	"context"
	"encoding/json"
	"errors"
	"maps"
	"sync"
	"time"
	"unicode/utf16"

	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/internal/resourcewire"
	"github.com/molecule-dev/molecule/go/internal/uuid"
)

const Category = "trash"
const table = "trashedItems"

var (
	ErrNotFound      = errors.New("trash: item not found")
	ErrResolved      = errors.New("trash: item has already been resolved")
	ErrNoRestore     = errors.New("trash: no restore handler")
	ErrInvalidData   = errors.New("trash: invalid snapshot")
	ErrInvalidReason = errors.New("trash: invalid reason")
	ErrInvalidTTL    = errors.New("trash: invalid retention window")
	ErrRestoreFailed = errors.New("trash: parent restoration failed")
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
	store       database.TransactionalDataStore
	owners      map[string]OwnerResolver
	callbacksMu sync.RWMutex
	callbacks   map[string]RestoreCallback
	clock       func() time.Time
}

func (s *Service) SetRestoreCallback(resourceType string, callback RestoreCallback) error {
	if !resourcewire.ReferenceSegment(resourceType) || callback == nil {
		return ErrNoRestore
	}
	s.callbacksMu.Lock()
	defer s.callbacksMu.Unlock()
	if s.callbacks == nil {
		s.callbacks = make(map[string]RestoreCallback)
	}
	s.callbacks[resourceType] = callback
	return nil
}

func (s *Service) GetRestoreCallback(resourceType string) (RestoreCallback, bool) {
	s.callbacksMu.RLock()
	defer s.callbacksMu.RUnlock()
	callback, found := s.callbacks[resourceType]
	return callback, found
}

func (s *Service) RemoveRestoreCallback(resourceType string) bool {
	s.callbacksMu.Lock()
	defer s.callbacksMu.Unlock()
	_, present := s.callbacks[resourceType]
	delete(s.callbacks, resourceType)
	return present
}

func (s *Service) ClearRestoreCallbacks() {
	s.callbacksMu.Lock()
	defer s.callbacksMu.Unlock()
	clear(s.callbacks)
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

// ActiveForResource returns the latest active snapshot belonging to the owner.
func (s *Service) ActiveForResource(ctx context.Context, parent OwnerContext) (TrashedItem, error) {
	where, err := scopeResource(parent)
	if err != nil {
		return TrashedItem{}, err
	}
	return first(ctx, s.store, active(where))
}

func (s *Service) Count(ctx context.Context, owner string, options Options) (int64, error) {
	if !uuid.Valid(owner) {
		return 0, ErrNotFound
	}
	return s.count(ctx, owner, options)
}

func (s *Service) count(ctx context.Context, owner string, options Options) (int64, error) {
	return s.store.Count(ctx, table, filter(owner, options))
}

func (s *Service) List(ctx context.Context, owner string, options Options) (Page, error) {
	if !uuid.Valid(owner) {
		return Page{}, ErrNotFound
	}
	return s.list(ctx, owner, options)
}

func (s *Service) list(ctx context.Context, owner string, options Options) (Page, error) {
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
	if !uuid.Valid(owner) || !uuid.Valid(id) {
		return TrashedItem{}, ErrNotFound
	}
	return s.restore(ctx, owner, scope(owner, id))
}

func (s *Service) restore(ctx context.Context, actor string, where []database.Condition) (TrashedItem, error) {
	var result TrashedItem
	err := s.store.WithinTransaction(ctx, func(ctx context.Context, tx database.DataStore) error {
		item, err := first(ctx, tx, where)
		if err != nil {
			return err
		}
		if item.RestoredAt != nil || item.PurgedAt != nil {
			return ErrResolved
		}
		callback, found := s.GetRestoreCallback(item.ResourceType)
		if !found || callback == nil {
			return ErrNoRestore
		}
		now := s.clock().UTC()
		claimed, err := tx.UpdateMany(ctx, table, active(append([]database.Condition(nil), where...)), database.Record{"restoredAt": now, "restoredBy": actor})
		if err != nil {
			return err
		}
		if claimed.Affected != 1 {
			return ErrResolved
		}
		if err = restoreParent(ctx, tx, item, callback); err != nil {
			return err
		}
		result, err = first(ctx, tx, where)
		return err
	})
	if err != nil {
		return TrashedItem{}, err
	}
	return result, nil
}

func restoreParent(ctx context.Context, store database.DataStore, item TrashedItem, callback RestoreCallback) (err error) {
	defer func() {
		if recover() != nil {
			err = ErrRestoreFailed
		}
	}()
	if callback(ctx, store, item) != nil {
		return ErrRestoreFailed
	}
	return nil
}

func (s *Service) Purge(ctx context.Context, owner, id string) (TrashedItem, error) {
	if !uuid.Valid(owner) || !uuid.Valid(id) {
		return TrashedItem{}, ErrNotFound
	}
	return s.purge(ctx, scope(owner, id))
}

func (s *Service) purge(ctx context.Context, where []database.Condition) (TrashedItem, error) {
	var result TrashedItem
	err := s.store.WithinTransaction(ctx, func(ctx context.Context, tx database.DataStore) error {
		condition := append(append([]database.Condition(nil), where...), database.Condition{Field: "purgedAt", Operator: database.IsNull})
		updated, err := tx.UpdateMany(ctx, table, condition, database.Record{"purgedAt": s.clock().UTC()})
		if err != nil {
			return err
		}
		if updated.Affected != 1 {
			return ErrNotFound
		}
		result, err = first(ctx, tx, where)
		return err
	})
	if err != nil {
		return TrashedItem{}, err
	}
	return result, nil
}

// PurgeExpired is a maintenance operation that soft-purges active expired rows.
func (s *Service) PurgeExpired(ctx context.Context, now time.Time) (int64, error) {
	if now.IsZero() {
		now = s.clock()
	}
	where := active([]database.Condition{{Field: "expiresAt", Operator: database.AtMost, Value: now.UTC()}})
	result, err := s.store.UpdateMany(ctx, table, where, database.Record{"purgedAt": now.UTC()})
	return result.Affected, err
}

// PurgeHard permanently removes one snapshot belonging to the given owner.
func (s *Service) PurgeHard(ctx context.Context, owner, id string) (bool, error) {
	if !uuid.Valid(owner) || !uuid.Valid(id) {
		return false, ErrNotFound
	}
	result, err := s.store.DeleteMany(ctx, table, scope(owner, id))
	return result.Affected == 1, err
}

// DeleteForResource permanently removes the given owner's snapshots for one parent.
func (s *Service) DeleteForResource(ctx context.Context, parent OwnerContext) (int64, error) {
	where, err := scopeResource(parent)
	if err != nil {
		return 0, err
	}
	result, err := s.store.DeleteMany(ctx, table, where)
	return result.Affected, err
}

func scopeResource(parent OwnerContext) ([]database.Condition, error) {
	if !uuid.Valid(parent.UserID) || !resourcewire.ReferenceSegment(parent.ResourceType) || !resourcewire.ReferenceSegment(parent.ResourceID) {
		return nil, ErrNotFound
	}
	return []database.Condition{{Field: "userId", Operator: database.Equal, Value: parent.UserID},
		{Field: "resourceType", Operator: database.Equal, Value: parent.ResourceType},
		{Field: "resourceId", Operator: database.Equal, Value: parent.ResourceID}}, nil
}

func read(ctx context.Context, store database.DataStore, owner, id string) (TrashedItem, error) {
	if !uuid.Valid(owner) || !uuid.Valid(id) {
		return TrashedItem{}, ErrNotFound
	}
	return first(ctx, store, scope(owner, id))
}

func first(ctx context.Context, store database.DataStore, where []database.Condition) (TrashedItem, error) {
	limit := 1
	rows, err := store.FindMany(ctx, table, database.FindOptions{Select: columns, AsText: []string{"snapshot"}, Where: where, Limit: &limit,
		Order: []database.Order{{Field: "trashedAt", Descending: true}, {Field: "id"}}})
	if err != nil {
		return TrashedItem{}, err
	}
	if len(rows) == 0 {
		return TrashedItem{}, ErrNotFound
	}
	return decode(rows[0])
}

func scope(owner, id string) []database.Condition {
	where := []database.Condition{{Field: "id", Operator: database.Equal, Value: id}}
	if owner != "" {
		where = append(where, database.Condition{Field: "userId", Operator: database.Equal, Value: owner})
	}
	return where
}

func filter(owner string, options Options) []database.Condition {
	where := make([]database.Condition, 0, 4)
	if owner != "" {
		where = append(where, database.Condition{Field: "userId", Operator: database.Equal, Value: owner})
	}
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
