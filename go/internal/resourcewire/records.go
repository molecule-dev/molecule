package resourcewire

import (
	"context"
	"errors"
	"unicode/utf16"

	"github.com/molecule-dev/molecule/go/core/database"
)

// ReferenceSegment validates a polymorphic identity using wire string length.
func ReferenceSegment(value string) bool {
	return value != "" && len(utf16.Encode([]rune(value))) <= 255
}

// LockOwner acquires the owning user row's write lock within the caller's
// transaction by retaining the current primary key.
func LockOwner(ctx context.Context, store database.DataStore, userID string) (bool, error) {
	lock, err := store.UpdateMany(ctx, "users", []database.Condition{{Field: "id", Operator: database.Equal, Value: userID}},
		database.Record{"id": userID})
	return lock.Affected == 1, err
}

// ReadOrCreate keeps client-requested references idempotent under concurrent writes.
func ReadOrCreate(ctx context.Context, store database.DataStore, table string, key []database.Condition, values database.Record) (database.Record, error) {
	record, _, err := FindOrCreate(ctx, store, table, key, values)
	return record, err
}

// FindOrCreate reports whether this call created the record.
func FindOrCreate(ctx context.Context, store database.DataStore, table string, key []database.Condition, values database.Record) (database.Record, bool, error) {
	for range 3 {
		current, err := store.FindOne(ctx, table, key)
		if err != nil || current != nil {
			return current, false, err
		}
		created, err := store.Create(ctx, table, values)
		if err == nil {
			return created.Data, true, nil
		}
		var conflict *database.UniqueViolation
		if !errors.As(err, &conflict) {
			return nil, false, err
		}
	}
	row, err := store.FindOne(ctx, table, key)
	if err == nil && row == nil {
		return nil, false, errors.New("resource: reference changed during creation")
	}
	return row, false, err
}
