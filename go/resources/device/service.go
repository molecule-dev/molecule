// Package device manages device records shared by sessions and push delivery.
package device

import (
	"context"
	"encoding/json"
	"errors"
	"slices"
	"sync"
	"time"
	"unicode/utf8"

	"github.com/molecule-dev/molecule/go/core/analytics"
	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/internal/resourcewire"
	"github.com/molecule-dev/molecule/go/internal/uuid"
)

const Category = "device"

var ErrDevice = errors.New("device: invalid device or owner")

type PushBinding struct {
	ID               string          `json:"id"`
	PushPlatform     string          `json:"pushPlatform,omitempty"`
	PushSubscription json.RawMessage `json:"pushSubscription"`
}

type Revocation struct {
	UserID   string
	DeviceID string // Empty when a set of devices was revoked.
}

type listener struct {
	id   uint64
	call func(Revocation)
}

type Service struct {
	pool      database.Pool
	clock     func() time.Time
	analytics analytics.Tracker
	mu        sync.RWMutex
	listeners []listener
	next      uint64
}

func New(pool database.Pool, clock func() time.Time, tracker analytics.Tracker) *Service {
	if clock == nil {
		clock = time.Now
	}
	return &Service{pool: pool, clock: clock, analytics: tracker}
}

// Insert persists a fresh device as part of the caller's session transaction.
func Insert(ctx context.Context, db database.Executor, userID, deviceID, name string, now time.Time) error {
	if name == "" {
		name = "Unknown"
	}
	_, err := db.Exec(ctx, `INSERT INTO "devices" ("id", "createdAt", "updatedAt", "userId", "name")
		VALUES ($1, $2, $2, $3, $4)`, deviceID, now.UTC(), userID, name)
	return err
}

func (s *Service) CreateOrUpdate(ctx context.Context, userID, name string) (deviceID string, err error) {
	if !uuid.Valid(userID) || utf8.RuneCountInString(name) > 255 {
		return "", ErrDevice
	}
	if name == "" {
		name = "Unknown"
	}
	pool, ok := s.pool.(database.InteractivePool)
	if !ok {
		return "", database.ErrTransactions
	}
	locks, ok := pool.(database.RowLockSQL)
	if !ok {
		return "", database.ErrTransactions
	}
	now, created := s.clock().UTC(), false
	err = pool.WithinTransaction(ctx, func(ctx context.Context, tx database.Transaction) error {
		owner, err := tx.Query(ctx, `SELECT "id" FROM "users" WHERE "id" = $1`+locks.ForUpdateClause(), userID)
		if err != nil {
			return err
		}
		if len(owner.Values) == 0 {
			return ErrDevice
		}
		rows, err := tx.Query(ctx, `SELECT "id" FROM "devices" WHERE "userId" = $1 AND "name" = $2
			ORDER BY "updatedAt" DESC, "id" ASC LIMIT 1`, userID, name)
		if err != nil {
			return err
		}
		if len(rows.Values) == 0 {
			deviceID, created = uuid.New(), true
			return Insert(ctx, tx, userID, deviceID, name, now)
		}
		deviceID = resourcewire.ID(rows.Values[0][0])
		_, err = tx.Exec(ctx, `UPDATE "devices" SET "updatedAt" = $1 WHERE "id" = $2`, now, deviceID)
		return err
	})
	if err != nil {
		return "", err
	}
	if created {
		s.track(ctx, analytics.Event{Name: "device.registered", UserID: userID, Properties: analytics.Properties{"deviceId": deviceID}})
	}
	return deviceID, nil
}

func (s *Service) RecordPushUpdate(ctx context.Context, id string, enabled *bool) {
	properties := analytics.Properties{"deviceId": id}
	if enabled != nil {
		properties["hasPushSubscription"] = *enabled
	}
	s.track(ctx, analytics.Event{Name: "device.push_subscribed", Properties: properties})
}

func (s *Service) RecordDeletion(ctx context.Context, id string) {
	s.track(ctx, analytics.Event{Name: "device.deleted", Properties: analytics.Properties{"deviceId": id}})
}

func (s *Service) track(ctx context.Context, event analytics.Event) {
	if s.analytics != nil {
		ctx, cancel := context.WithTimeout(ctx, 2*time.Second)
		defer cancel()
		_ = s.analytics.Track(ctx, event)
	}
}

func (s *Service) UpdateLastSeen(ctx context.Context, id string) error {
	if !uuid.Valid(id) {
		return ErrDevice
	}
	_, err := s.pool.Exec(ctx, `UPDATE "devices" SET "updatedAt" = $1 WHERE "id" = $2`, s.clock().UTC(), id)
	return err
}

func (s *Service) Exists(ctx context.Context, id string) (bool, error) {
	if !uuid.Valid(id) {
		return false, nil
	}
	rows, err := s.pool.Query(ctx, `SELECT "id" FROM "devices" WHERE "id" = $1`, id)
	return len(rows.Values) != 0, err
}

func (s *Service) ExistsForUser(ctx context.Context, userID, id string) (bool, error) {
	if !uuid.Valid(userID) || !uuid.Valid(id) {
		return false, nil
	}
	rows, err := s.pool.Query(ctx, `SELECT "id" FROM "devices" WHERE "id" = $1 AND "userId" = $2`, id, userID)
	return len(rows.Values) != 0, err
}

func (s *Service) Delete(ctx context.Context, id string) error {
	if !uuid.Valid(id) {
		return ErrDevice
	}
	count, err := s.pool.Exec(ctx, `DELETE FROM "devices" WHERE "id" = $1`, id)
	if err == nil && count > 0 {
		s.NotifyRevoked(Revocation{DeviceID: id})
	}
	return err
}

func (s *Service) DeleteForUser(ctx context.Context, userID, id string) (bool, error) {
	if !uuid.Valid(userID) || !uuid.Valid(id) {
		return false, nil
	}
	count, err := s.pool.Exec(ctx, `DELETE FROM "devices" WHERE "id" = $1 AND "userId" = $2`, id, userID)
	if err == nil && count > 0 {
		s.NotifyRevoked(Revocation{UserID: userID, DeviceID: id})
	}
	return count != 0, err
}

func (s *Service) DeleteByUserID(ctx context.Context, userID string) error {
	if !uuid.Valid(userID) {
		return ErrDevice
	}
	return s.deleteMany(ctx, userID, `DELETE FROM "devices" WHERE "userId" = $1`, userID)
}

func (s *Service) DeleteOthersByUserID(ctx context.Context, userID, keep string) error {
	if !uuid.Valid(userID) || !uuid.Valid(keep) {
		return ErrDevice
	}
	return s.deleteMany(ctx, userID, `DELETE FROM "devices" WHERE "userId" = $1 AND "id" <> $2
		AND EXISTS (SELECT 1 FROM "devices" WHERE "id" = $2 AND "userId" = $1)`, userID, keep)
}

func (s *Service) deleteMany(ctx context.Context, userID, statement string, args ...any) error {
	count, err := s.pool.Exec(ctx, statement, args...)
	if err == nil && count > 0 {
		s.NotifyRevoked(Revocation{UserID: userID})
	}
	return err
}

func (s *Service) GetWithPushSubscription(ctx context.Context, userID string) ([]PushBinding, error) {
	if !uuid.Valid(userID) {
		return nil, ErrDevice
	}
	rows, err := s.pool.Query(ctx, `SELECT "id", "pushPlatform", "pushSubscription" FROM "devices"
		WHERE "userId" = $1 AND "hasPushSubscription" = TRUE ORDER BY "id"`, userID)
	if err != nil {
		return nil, err
	}
	result := make([]PushBinding, 0, len(rows.Values))
	for _, row := range rows.Values {
		var subscription json.RawMessage
		if stored, ok := row[2].(string); ok && json.Valid([]byte(stored)) {
			subscription = json.RawMessage(stored)
		}
		platform, _ := row[1].(string)
		result = append(result, PushBinding{resourcewire.ID(row[0]), platform, subscription})
	}
	return result, nil
}

func (s *Service) OnRevoked(call func(Revocation)) func() {
	if call == nil {
		return func() {}
	}
	s.mu.Lock()
	s.next++
	id := s.next
	s.listeners = append(s.listeners, listener{id, call})
	s.mu.Unlock()
	return func() {
		s.mu.Lock()
		s.listeners = slices.DeleteFunc(s.listeners, func(entry listener) bool { return entry.id == id })
		s.mu.Unlock()
	}
}

// NotifyRevoked dispatches a revocation after its database transaction commits.
func (s *Service) NotifyRevoked(event Revocation) {
	s.mu.RLock()
	listeners := slices.Clone(s.listeners)
	s.mu.RUnlock()
	for _, entry := range listeners {
		func() {
			defer func() { _ = recover() }()
			entry.call(event)
		}()
	}
}
