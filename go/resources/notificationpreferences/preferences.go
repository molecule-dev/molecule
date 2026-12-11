// Package notificationpreferences stores per-type notification channel options.
package notificationpreferences

import (
	"context"
	"encoding/json"
	"errors"
	"time"

	"github.com/molecule-dev/molecule/go/core/database"
	"github.com/molecule-dev/molecule/go/core/notificationcenter"
	"github.com/molecule-dev/molecule/go/internal/resourcewire"
)

const table = "notifications_preferences"

type Channel = notificationcenter.Channel
type Preferences map[string]map[Channel]bool

var ErrInvalidPatch = errors.New("notificationpreferences: invalid preference patch")
var ErrOwnerNotFound = errors.New("notificationpreferences: owner not found")

// Service protects updates with a database lock on the user row. Both app
// instances and concurrent requests observe the same merged preferences.
type Service struct {
	store database.TransactionalDataStore
	clock func() time.Time
}

func New(store database.TransactionalDataStore, clock func() time.Time) *Service {
	if clock == nil {
		clock = time.Now
	}
	return &Service{store: store, clock: clock}
}

func (s *Service) Get(ctx context.Context, userID string) (Preferences, error) {
	prefs, _, err := load(ctx, s.store, userID)
	return prefs, err
}

func (s *Service) IsEnabled(ctx context.Context, userID, kind string, channel Channel) (bool, error) {
	if !channel.Valid() {
		return false, ErrInvalidPatch
	}
	prefs, err := s.Get(ctx, userID)
	if err != nil {
		return false, err
	}
	enabled, present := prefs[kind][channel]
	return !present || enabled, nil
}

func ParsePatch(body map[string]json.RawMessage) (Preferences, error) {
	if body == nil {
		return nil, ErrInvalidPatch
	}
	prefs := make(Preferences, len(body))
	for kind, raw := range body {
		var channels map[Channel]json.RawMessage
		if kind == "" || json.Unmarshal(raw, &channels) != nil || channels == nil {
			return nil, ErrInvalidPatch
		}
		toggles := make(map[Channel]bool, len(channels))
		for channel, flag := range channels {
			var enabled *bool
			if !channel.Valid() || json.Unmarshal(flag, &enabled) != nil || enabled == nil {
				return nil, ErrInvalidPatch
			}
			toggles[channel] = *enabled
		}
		prefs[kind] = toggles
	}
	return prefs, nil
}

func (s *Service) Update(ctx context.Context, userID string, patch Preferences) (Preferences, error) {
	if err := validate(patch); err != nil {
		return nil, err
	}
	if userID == "" {
		return nil, ErrOwnerNotFound
	}
	var result Preferences
	err := s.store.WithinTransaction(ctx, func(ctx context.Context, store database.DataStore) error {
		locked, err := resourcewire.LockOwner(ctx, store, userID)
		if err != nil {
			return err
		}
		if !locked {
			return ErrOwnerNotFound
		}
		result, err = apply(ctx, store, userID, patch, s.clock().UTC())
		return err
	})
	if err != nil {
		return nil, err
	}
	return result, nil
}

func validate(patch Preferences) error {
	for kind, channels := range patch {
		if kind == "" || channels == nil {
			return ErrInvalidPatch
		}
		for channel := range channels {
			if !channel.Valid() {
				return ErrInvalidPatch
			}
		}
	}
	return nil
}

func apply(ctx context.Context, store database.DataStore, userID string, patch Preferences, now time.Time) (Preferences, error) {
	prefs, existing, err := load(ctx, store, userID)
	if err != nil {
		return nil, err
	}
	for kind, channels := range patch {
		if prefs[kind] == nil {
			prefs[kind] = map[Channel]bool{
				notificationcenter.Email: true, notificationcenter.Push: true,
				notificationcenter.SMS: true, notificationcenter.InApp: true,
			}
		}
		for channel, enabled := range channels {
			prefs[kind][channel] = enabled
		}
	}
	raw, err := resourcewire.JSONText(prefs, false)
	if err != nil {
		return nil, err
	}
	values := database.Record{"preferences": raw, "updatedAt": now}
	if existing {
		_, err = store.UpdateMany(ctx, table, owner(userID), values)
	} else {
		values["userId"], values["createdAt"] = userID, now
		_, err = store.Create(ctx, table, values)
	}
	return prefs, err
}

func load(ctx context.Context, store database.DataStore, userID string) (Preferences, bool, error) {
	if userID == "" {
		return nil, false, ErrOwnerNotFound
	}
	row, err := store.FindOne(ctx, table, owner(userID))
	if err != nil {
		return nil, false, err
	}
	prefs, err := resourcewire.DecodeJSON[Preferences](row["preferences"])
	if err != nil {
		return nil, false, err
	}
	if prefs == nil {
		prefs = make(Preferences)
	}
	return prefs, row != nil, nil
}

func owner(userID string) []database.Condition {
	return []database.Condition{{Field: "userId", Operator: database.Equal, Value: userID}}
}
