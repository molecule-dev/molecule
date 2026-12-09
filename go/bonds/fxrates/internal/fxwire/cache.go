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
	return Cache{local, shared, ttl, cachePrefix(key)}, nil
}

// NewSharedCache disables per-process caching and allows brief shared reuse.
func NewSharedCache(key string, shared cache.Provider) Cache {
	return Cache{shared: shared, ttl: time.Second, prefix: cachePrefix(key)}
}

func cachePrefix(key string) string {
	digest := sha256.Sum256([]byte(key))
	return "molecule:fx-rates:" + hex.EncodeToString(digest[:16]) + ":"
}

func Load[T any](ctx context.Context, memo Cache, key string, valid func(T) bool, fetch func(context.Context) (T, error)) (T, error) {
	var value T
	if memo.memory == nil && memo.shared == nil {
		return fetch(ctx)
	}
	load := func(ctx context.Context) ([]byte, error) {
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
	}
	var encoded []byte
	var err error
	if memo.memory == nil {
		encoded, err = load(ctx)
	} else {
		encoded, err = memo.memory.GetOrSet(ctx, key, load, cache.Options{TTL: memo.ttl})
	}
	if err != nil {
		return value, err
	}
	err = json.Unmarshal(encoded, &value)
	return value, err
}
