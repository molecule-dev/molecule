package redis

import native "github.com/redis/go-redis/v9"

// Each script checks the queue generation before touching message state.
// Keys are registry, ready, in-flight, messages, attempts, receipts, timestamps,
// deduplication index, retention index, sequence, and retained failed jobs.
const prelude = `
if redis.call('HGET', KEYS[1], ARGV[1]) ~= ARGV[2] then
  return redis.error_reply('MOLECULE_QUEUE_CLOSED')
end
local current = redis.call('TIME')
local now = tonumber(current[1]) * 1000 + math.floor(tonumber(current[2]) / 1000)
local function remove(member)
  local id = string.sub(member, 18)
  redis.call('ZREM', KEYS[2], member)
  redis.call('ZREM', KEYS[3], member)
  redis.call('HDEL', KEYS[4], member)
  redis.call('HDEL', KEYS[5], member)
  redis.call('HDEL', KEYS[6], member)
  redis.call('HDEL', KEYS[7], member)
  redis.call('HDEL', KEYS[8], id)
  redis.call('ZREM', KEYS[9], member)
end
local function prune()
  local expired = redis.call('ZRANGEBYSCORE', KEYS[9], '-inf', now, 'LIMIT', 0, 100)
  for _, member in ipairs(expired) do
    remove(member)
  end
end
`

var sendScript = native.NewScript(prelude + `
prune()
local id = ARGV[3]
if redis.call('HEXISTS', KEYS[8], id) == 1 then
  return id
end
local sequence = redis.call('INCR', KEYS[10])
local member = string.format('%016d:', sequence) .. id
redis.call('HSET', KEYS[4], member, ARGV[4])
redis.call('HSET', KEYS[7], member, now)
redis.call('HSET', KEYS[8], id, member)
redis.call('ZADD', KEYS[2], now + tonumber(ARGV[5]), member)
if tonumber(ARGV[6]) > 0 then
  redis.call('ZADD', KEYS[9], now + tonumber(ARGV[6]), member)
end
return id
`)

var receiveScript = native.NewScript(prelude + `
prune()
local count = tonumber(ARGV[3])
local expired = redis.call('ZRANGEBYSCORE', KEYS[3], '-inf', now, 'LIMIT', 0, 100)
for _, member in ipairs(expired) do
  redis.call('ZREM', KEYS[3], member)
  redis.call('HDEL', KEYS[6], member)
  redis.call('ZADD', KEYS[2], now, member)
end
local result = {}
local ready = redis.call('ZRANGEBYSCORE', KEYS[2], '-inf', now, 'LIMIT', 0, count)
for _, member in ipairs(ready) do
  local body = redis.call('HGET', KEYS[4], member)
  if body then
    local attempts = redis.call('HINCRBY', KEYS[5], member, 1)
    if attempts <= tonumber(ARGV[6]) then
      local receipt = ARGV[5] .. '-' .. tostring(#result)
      redis.call('ZREM', KEYS[2], member)
      redis.call('ZADD', KEYS[3], now + tonumber(ARGV[4]), member)
      redis.call('HSET', KEYS[6], member, receipt)
      result[#result + 1] = {member, body, receipt, attempts, redis.call('HGET', KEYS[7], member)}
    else
      redis.call('HSET', KEYS[11], member, body)
      remove(member)
    end
  else
    remove(member)
  end
end
return result
`)

var settleScript = native.NewScript(prelude + `
local member = ARGV[3]
local receipt = redis.call('HGET', KEYS[6], member)
local leased = redis.call('ZSCORE', KEYS[3], member)
if receipt ~= ARGV[4] or not leased or tonumber(leased) <= now then
  return 0
end
if ARGV[5] == 'ack' then
  remove(member)
else
  redis.call('ZREM', KEYS[3], member)
  redis.call('HDEL', KEYS[6], member)
  redis.call('ZADD', KEYS[2], now + tonumber(ARGV[6]), member)
end
return 1
`)

var sizeScript = native.NewScript(prelude + `
prune()
return redis.call('ZCARD', KEYS[2]) + redis.call('ZCARD', KEYS[3])
`)

var clearScript = native.NewScript(prelude + `
for index = 2, #KEYS do
  redis.call('DEL', KEYS[index])
end
if ARGV[3] == 'delete' then
  redis.call('HDEL', KEYS[1], ARGV[1])
end
return 1
`)
