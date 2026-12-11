package resourcewire

import (
	"context"
	"crypto/sha256"
	"errors"

	"github.com/molecule-dev/molecule/go/core/database"
)

const LockShardCount = 64

// LockShard acquires a shared database row from a resource's preseeded lock table.
func LockShard(ctx context.Context, tx database.DataStore, table, key string) error {
	digest := sha256.Sum256([]byte(key))
	slot := int(digest[0]) % LockShardCount
	result, err := tx.UpdateMany(ctx, table, []database.Condition{{Field: "slot", Operator: database.Equal, Value: slot}},
		database.Record{"slot": slot})
	if err == nil && result.Affected != 1 {
		return errors.New("resource: shard lock is unavailable")
	}
	return err
}
