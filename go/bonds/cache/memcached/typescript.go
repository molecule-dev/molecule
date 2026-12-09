package memcached

import (
	"context"
	"crypto/rand"
	"encoding/binary"
	"errors"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/bradfitz/gomemcache/memcache"

	"github.com/molecule-dev/molecule/go/bonds/cache/internal/operations"
	"github.com/molecule-dev/molecule/go/core/cache"
)

type typeScriptStore struct {
	operations.Operations
	backend  backend
	prefix   string
	ttl      time.Duration
	mu       sync.RWMutex
	closed   bool
	closeErr error
}

var _ cache.Provider = (*typeScriptStore)(nil)

var typeScriptPrefix = regexp.MustCompile(`^[a-zA-Z0-9_.-]{1,80}:$`)

const maxSafeVersion = 1<<53 - 1

func newTypeScriptStore(connection backend, prefix string, ttl time.Duration) (*typeScriptStore, error) {
	if !typeScriptPrefix.MatchString(prefix) || ttl < 0 {
		return nil, errors.New("cache memcached: expected a dedicated TypeScript prefix and nonnegative TTL")
	}
	store := &typeScriptStore{backend: connection, prefix: prefix, ttl: ttl}
	store.Operations.Store = store
	return store, nil
}

func (s *typeScriptStore) version(ctx context.Context) (uint64, error) {
	key := s.prefix + "__version__"
	for range 5 {
		raw, found, err := s.backend.Read(ctx, key)
		if err != nil {
			return 0, err
		}
		if found {
			value, err := strconv.ParseUint(string(raw), 10, 53)
			if err != nil || value == 0 {
				return 0, errors.New("cache memcached: invalid TypeScript version")
			}
			return value, nil
		}
		// A fresh version avoids recovering stale keys when Memcached evicts
		// the version marker before it evicts the data.
		var unique [8]byte
		rand.Read(unique[:])
		value := 1 + binary.BigEndian.Uint64(unique[:])%(1<<48-1)
		added, err := s.backend.Add(ctx, key, []byte(strconv.FormatUint(value, 10)))
		if err != nil || added {
			return value, err
		}
	}
	return 0, errors.New("cache memcached: could not initialize TypeScript version")
}

func (s *typeScriptStore) effectivePrefix(ctx context.Context) (string, error) {
	value, err := s.version(ctx)
	if err != nil {
		return "", err
	}
	return s.prefix + "v" + strconv.FormatUint(value, 10) + ":", nil
}

func canShareKey(prefix, key string) bool {
	return key != "" && len(prefix)+len("_tags:")+len(key) <= 250 &&
		strings.IndexFunc(key, func(char rune) bool { return char <= 32 || char == 127 }) < 0
}

func sharedDataKey(prefix, key string) bool {
	return canShareKey(prefix, key) && !strings.HasPrefix(key, "_tag:") && !strings.HasPrefix(key, "_tags:")
}

func sharedLines(raw []byte) []string {
	// The npm client prefixes embedded newlines with a backslash on the wire.
	// Earlier Go versions used bare newlines, which remain valid delimiters.
	decoded := strings.ReplaceAll(string(raw), "\\\n", "\n")
	return slices.DeleteFunc(strings.Split(decoded, "\n"), func(line string) bool { return line == "" })
}

func sharedLineValue(lines ...string) []byte {
	return []byte(strings.Join(lines, "\\\n") + "\\\n")
}

var errSharedClosed = errors.New("cache memcached: shared provider closed")
var errSharedKey = errors.New("cache memcached: invalid shared key or tag")

func (s *typeScriptStore) Get(ctx context.Context, key string) ([]byte, bool, error) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	if s.closed {
		return nil, false, errSharedClosed
	}
	prefix, err := s.effectivePrefix(ctx)
	if err != nil {
		return nil, false, ctx.Err()
	}
	if !sharedDataKey(prefix, key) {
		return nil, false, errSharedKey
	}
	data, found, err := s.backend.Read(ctx, prefix+key)
	if err != nil {
		return nil, false, ctx.Err()
	}
	return data, found, nil
}

// GetMany reads one version of the namespace and groups its cache lookups by server.
func (s *typeScriptStore) GetMany(ctx context.Context, keys []string) (map[string][]byte, error) {
	result := make(map[string][]byte)
	if len(keys) == 0 {
		return result, nil
	}
	s.mu.RLock()
	defer s.mu.RUnlock()
	if s.closed {
		return nil, errSharedClosed
	}
	prefix, err := s.effectivePrefix(ctx)
	if err != nil {
		return result, ctx.Err()
	}
	fullKeys := make([]string, len(keys))
	for index, key := range keys {
		if !sharedDataKey(prefix, key) {
			return nil, errSharedKey
		}
		fullKeys[index] = prefix + key
	}
	const batchSize = 128
	for batch := range slices.Chunk(fullKeys, batchSize) {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		items, err := s.backend.client.GetMulti(batch)
		if err != nil {
			clear(result)
			return result, ctx.Err()
		}
		for key, item := range items {
			if logical, matched := strings.CutPrefix(key, prefix); matched {
				result[logical] = item.Value
			}
		}
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	return result, nil
}

func (s *typeScriptStore) Set(ctx context.Context, key string, data []byte, options cache.Options) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return errSharedClosed
	}
	prefix, err := s.effectivePrefix(ctx)
	if err != nil {
		return err
	}
	if !sharedDataKey(prefix, key) || options.TTL < 0 || (options.TTL > 0 && options.NoExpiration) || len(options.Tags) > 64 {
		return errors.New("cache memcached: invalid shared key, TTL or tag count")
	}
	for _, tag := range options.Tags {
		if !canShareKey(prefix, tag) {
			return errSharedKey
		}
	}
	ttl := options.TTL
	if ttl == 0 && !options.NoExpiration {
		ttl = s.ttl
	}
	if err := s.detach(ctx, prefix, key); err != nil {
		return err
	}
	for _, tag := range options.Tags {
		if err := s.changeTag(ctx, prefix+"_tag:"+tag, prefix+key, true); err != nil {
			return err
		}
	}
	if len(options.Tags) != 0 {
		if err := s.backend.Write(ctx, prefix+"_tags:"+key, sharedLineValue(options.Tags...), ttl); err != nil {
			return err
		}
	}
	return s.backend.Write(ctx, prefix+key, data, ttl)
}

func (s *typeScriptStore) Delete(ctx context.Context, key string) (bool, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return false, errSharedClosed
	}
	prefix, err := s.effectivePrefix(ctx)
	if err != nil {
		return false, ctx.Err()
	}
	if !sharedDataKey(prefix, key) {
		return false, errSharedKey
	}
	if err := s.detach(ctx, prefix, key); err != nil {
		return false, ctx.Err()
	}
	removed, err := s.backend.Remove(ctx, prefix+key)
	if err != nil {
		return false, ctx.Err()
	}
	return removed, nil
}

func (s *typeScriptStore) detach(ctx context.Context, prefix, key string) error {
	index := prefix + "_tags:" + key
	raw, found, err := s.backend.Read(ctx, index)
	if err != nil || !found {
		return err
	}
	for _, tag := range sharedLines(raw) {
		if !canShareKey(prefix, tag) {
			continue
		}
		if err := s.changeTag(ctx, prefix+"_tag:"+tag, prefix+key, false); err != nil {
			return err
		}
	}
	_, err = s.backend.Remove(ctx, index)
	return err
}

func (s *typeScriptStore) changeTag(ctx context.Context, key, member string, include bool) error {
	for range 8 {
		if err := ctx.Err(); err != nil {
			return err
		}
		item, err := s.backend.client.Get(key)
		if errors.Is(err, memcache.ErrCacheMiss) {
			if !include {
				return nil
			}
			added, err := s.backend.Add(ctx, key, sharedLineValue(member))
			if err != nil || added {
				return err
			}
			continue
		}
		if err != nil {
			return err
		}
		members := sharedLines(item.Value)
		if include && !slices.Contains(members, member) {
			members = append(members, member)
		}
		if !include {
			members = slices.DeleteFunc(members, func(name string) bool { return name == member })
		}
		item.Value = sharedLineValue(members...)
		item.Expiration = 0
		if len(item.Value) > 1<<20 {
			return errors.New("cache memcached: shared tag membership exceeds the size limit")
		}
		err = s.backend.client.CompareAndSwap(item)
		if !errors.Is(err, memcache.ErrCASConflict) && !errors.Is(err, memcache.ErrNotStored) && !errors.Is(err, memcache.ErrCacheMiss) {
			return err
		}
	}
	return errors.New("cache memcached: shared tag membership changed too often")
}

func (s *typeScriptStore) InvalidateTag(ctx context.Context, tag string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return errSharedClosed
	}
	prefix, err := s.effectivePrefix(ctx)
	if err != nil {
		return err
	}
	if !canShareKey(prefix, tag) {
		return errSharedKey
	}
	tagKey := prefix + "_tag:" + tag
	raw, found, err := s.backend.Read(ctx, tagKey)
	if err != nil || !found {
		return err
	}
	for _, member := range sharedLines(raw) {
		key, belongs := strings.CutPrefix(member, prefix)
		if !belongs || !sharedDataKey(prefix, key) {
			continue
		}
		tags, _, err := s.backend.Read(ctx, prefix+"_tags:"+key)
		if err != nil {
			return err
		}
		if slices.Contains(sharedLines(tags), tag) {
			if err := s.detach(ctx, prefix, key); err != nil {
				return err
			}
			if _, err := s.backend.Remove(ctx, member); err != nil {
				return err
			}
		} else if err := s.changeTag(ctx, tagKey, member, false); err != nil {
			return err
		}
	}
	return nil
}

func (s *typeScriptStore) Clear(ctx context.Context) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return errSharedClosed
	}
	for range 5 {
		value, err := s.version(ctx)
		if err != nil {
			return err
		}
		if value >= maxSafeVersion {
			return errors.New("cache memcached: TypeScript version limit reached")
		}
		if _, err = s.backend.client.Increment(s.prefix+"__version__", 1); !errors.Is(err, memcache.ErrCacheMiss) {
			return err
		}
	}
	return errors.New("cache memcached: unable to advance TypeScript version")
}

func (s *typeScriptStore) Ping(ctx context.Context) error {
	s.mu.RLock()
	defer s.mu.RUnlock()
	if s.closed {
		return errSharedClosed
	}
	return s.backend.Ping(ctx)
}

func (s *typeScriptStore) Close() error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if !s.closed {
		s.closed = true
		s.closeErr = s.backend.Close()
	}
	return s.closeErr
}
