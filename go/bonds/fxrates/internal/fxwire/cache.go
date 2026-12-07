package fxwire

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"time"

	"github.com/molecule-dev/molecule/go/bonds/cache/memory"
	"github.com/molecule-dev/molecule/go/core/cache"
)

type Cache struct {
	memory *memory.Provider
	shared cache.Provider
	ttl    time.Duration
	prefix string
}

func NewCache(key string, ttl time.Duration, shared cache.Provider, clock func() time.Time) (Cache, error) {
	if ttl == 0 {
		ttl = time.Hour
	}
	local, err := memory.New(memory.Config{Capacity: 256, DefaultTTL: ttl, Clock: clock})
	if err != nil {
		return Cache{}, err
	}
	digest := sha256.Sum256([]byte(key))
	return Cache{local, shared, ttl, "molecule:fx-rates:" + hex.EncodeToString(digest[:16]) + ":"}, nil
}

func Load[T any](ctx context.Context, memo Cache, key string, valid func(T) bool, fetch func(context.Context) (T, error)) (T, error) {
	var value T
	encoded, err := memo.memory.GetOrSet(ctx, key, func(ctx context.Context) ([]byte, error) {
		if memo.shared != nil {
			if data, found, err := memo.shared.Get(ctx, memo.prefix+key); err == nil && found {
				var cached T
				if json.Unmarshal(data, &cached) == nil && valid(cached) {
					return data, nil
				}
			}
		}
		loaded, err := fetch(ctx)
		if err != nil {
			return nil, err
		}
		data, err := json.Marshal(loaded)
		if err == nil && memo.shared != nil {
			_ = memo.shared.Set(ctx, memo.prefix+key, data, cache.Options{TTL: memo.ttl})
		}
		return data, err
	}, cache.Options{TTL: memo.ttl})
	if err != nil {
		return value, err
	}
	err = json.Unmarshal(encoded, &value)
	return value, err
}
