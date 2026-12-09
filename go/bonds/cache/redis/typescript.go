package redis

import (
	"context"
	"encoding/json"
	"errors"
	"regexp"
	"slices"
	"strings"
	"sync"
	"time"

	native "github.com/redis/go-redis/v9"

	"github.com/molecule-dev/molecule/go/bonds/cache/internal/operations"
	"github.com/molecule-dev/molecule/go/core/cache"
)

type typeScriptStore struct {
	operations.Operations
	redis     *native.Client
	prefix    string
	ttl       time.Duration
	closeOnce sync.Once
	closeErr  error
}

var _ cache.Provider = (*typeScriptStore)(nil)

var typeScriptPrefix = regexp.MustCompile(`^[a-zA-Z0-9_.-]{1,80}:$`)

func newTypeScriptStore(client *native.Client, prefix string, ttl time.Duration) (*typeScriptStore, error) {
	if !typeScriptPrefix.MatchString(prefix) || ttl < 0 {
		return nil, errors.New("cache redis: expected a dedicated TypeScript prefix and nonnegative TTL")
	}
	store := &typeScriptStore{redis: client, prefix: prefix, ttl: ttl}
	store.Operations.Store = store
	return store, nil
}

func sharedCacheKey(key string) bool {
	return key != "" && len(key) <= 4096 && !strings.HasPrefix(key, "_tag:") && !strings.HasPrefix(key, "_tags:")
}

func (s *typeScriptStore) Get(ctx context.Context, key string) ([]byte, bool, error) {
	if !sharedCacheKey(key) {
		return nil, false, errors.New("cache redis: invalid shared cache key")
	}
	value, err := s.redis.Get(ctx, s.prefix+key).Bytes()
	if err != nil {
		return nil, false, ctx.Err()
	}
	return value, true, nil
}

func (s *typeScriptStore) Set(ctx context.Context, key string, data []byte, options cache.Options) error {
	if !sharedCacheKey(key) || options.TTL < 0 || options.TTL > 0 && options.NoExpiration || len(options.Tags) > 64 {
		return errors.New("cache redis: invalid shared cache key, TTL or tag count")
	}
	for _, tag := range options.Tags {
		if tag == "" || len(tag) > 4096 {
			return errors.New("cache redis: invalid shared cache tag")
		}
	}
	ttl := options.TTL
	if ttl == 0 && !options.NoExpiration {
		ttl = s.ttl
	}
	milliseconds := ttl.Milliseconds()
	if ttl%time.Millisecond != 0 {
		milliseconds++
	}
	tags, err := json.Marshal(options.Tags)
	if err != nil {
		return err
	}
	if len(tags) > 262144 {
		return errors.New("cache redis: shared cache tags exceed the size limit")
	}
	return mutateTypeScriptKey.Run(ctx, s.redis, []string{s.prefix + key, s.prefix + "_tags:" + key},
		s.prefix, key, "set", data, tags, milliseconds).Err()
}

func (s *typeScriptStore) Delete(ctx context.Context, key string) (bool, error) {
	if !sharedCacheKey(key) {
		return false, errors.New("cache redis: invalid shared cache key")
	}
	count, err := mutateTypeScriptKey.Run(ctx, s.redis, []string{s.prefix + key, s.prefix + "_tags:" + key},
		s.prefix, key, "delete").Int64()
	return count != 0, err
}

func (s *typeScriptStore) InvalidateTag(ctx context.Context, tag string) error {
	if tag == "" || len(tag) > 4096 {
		return errors.New("cache redis: invalid shared cache tag")
	}
	for {
		count, err := removeTaggedTypeScriptKeys.Run(ctx, s.redis, []string{s.prefix + "_tag:" + tag}, s.prefix, tag).Int64()
		if err != nil || count < 100 {
			return err
		}
	}
}

func (s *typeScriptStore) Clear(ctx context.Context) error {
	var cursor uint64
	for {
		names, next, err := s.redis.Scan(ctx, cursor, s.prefix+"*", 100).Result()
		if err != nil {
			return err
		}
		names = slices.DeleteFunc(names, func(name string) bool { return !strings.HasPrefix(name, s.prefix) })
		if len(names) != 0 {
			if err = s.redis.Unlink(ctx, names...).Err(); err != nil {
				return err
			}
		}
		if next == 0 {
			return nil
		}
		cursor = next
	}
}

func (s *typeScriptStore) Ping(ctx context.Context) error { return s.redis.Ping(ctx).Err() }

func (s *typeScriptStore) Close() error {
	s.closeOnce.Do(func() { s.closeErr = s.redis.Close() })
	return s.closeErr
}

const typeScriptTagHelpers = `
local prefix = ARGV[1]
local function decode_tags(raw)
  if type(raw) ~= 'string' or #raw > 262144 then return {} end
  local valid, tags = pcall(cjson.decode, raw)
  if not valid or type(tags) ~= 'table' then return {} end
  return tags
end
local function detach(key, index, tags)
  for _, tag in ipairs(tags) do
    if type(tag) == 'string' then redis.pcall('SREM', prefix .. '_tag:' .. tag, key) end
  end
  redis.call('DEL', index)
end
`

var mutateTypeScriptKey = native.NewScript(typeScriptTagHelpers + `
local key = ARGV[2]
local index = KEYS[2]
local tags = decode_tags(ARGV[5])
for _, tag in ipairs(tags) do
  local kind = redis.call('TYPE', prefix .. '_tag:' .. tag).ok
  if kind ~= 'none' and kind ~= 'set' then return redis.error_reply('invalid shared cache tag storage') end
end
detach(key, index, decode_tags(redis.pcall('GET', index)))
if ARGV[3] == 'delete' then return redis.call('DEL', KEYS[1]) end
local function write(name, value)
  if ARGV[6] == '0' then redis.call('SET', name, value)
  else redis.call('SET', name, value, 'PX', ARGV[6]) end
end
write(KEYS[1], ARGV[4])
for _, tag in ipairs(tags) do redis.call('SADD', prefix .. '_tag:' .. tag, key) end
if #tags > 0 then write(index, ARGV[5]) end
return 1
`)

var removeTaggedTypeScriptKeys = native.NewScript(typeScriptTagHelpers + `
local keys = redis.call('SPOP', KEYS[1], 100)
for _, key in ipairs(keys) do
  if #key > 0 and #key <= 4096 and key:sub(1, 5) ~= '_tag:' and key:sub(1, 6) ~= '_tags:' then
    local index = prefix .. '_tags:' .. key
    local tags = decode_tags(redis.pcall('GET', index))
    for _, tag in ipairs(tags) do
      if tag == ARGV[2] then
        detach(key, index, tags)
        redis.call('DEL', prefix .. key)
        break
      end
    end
  end
end
return #keys
`)
