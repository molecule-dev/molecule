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

// ReadOrCreate keeps client-requested references idempotent under concurrent writes.
func ReadOrCreate(ctx context.Context, store database.DataStore, table string, key []database.Condition, values database.Record) (database.Record, error) {
	for range 3 {
		current, err := store.FindOne(ctx, table, key)
		if err != nil || current != nil {
			return current, err
		}
		created, err := store.Create(ctx, table, values)
		if err == nil {
			return created.Data, nil
		}
		var conflict *database.UniqueViolation
		if !errors.As(err, &conflict) {
			return nil, err
		}
	}
	row, err := store.FindOne(ctx, table, key)
	if err == nil && row == nil {
		return nil, errors.New("resource: reference changed during creation")
	}
	return row, err
}
