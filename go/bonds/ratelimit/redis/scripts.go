package redis

import native "github.com/redis/go-redis/v9"

// Redis time makes the window identical across app instances even when their
// system clocks differ. Check uses ZCOUNT and leaves storage untouched.
const clock = `
local stamp = redis.call('TIME')
local now = tonumber(stamp[1]) * 1000 + math.floor(tonumber(stamp[2]) / 1000)
local window = tonumber(ARGV[1])
local cutoff = now - window
`

var readScript = native.NewScript(clock + `
local count = redis.call('ZCOUNT', KEYS[1], '(' .. cutoff, '+inf')
return { now, count }
`)

var consumeScript = native.NewScript(clock + `
local max = tonumber(ARGV[2])
local cost = tonumber(ARGV[3])
local id = ARGV[4]
redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', cutoff)
local count = redis.call('ZCARD', KEYS[1])
if cost > max - count then
  return { now, count, 0 }
end
for i = 1, cost do
  redis.call('ZADD', KEYS[1], now, id .. ':' .. i)
end
redis.call('PEXPIRE', KEYS[1], window)
return { now, count + cost, 1 }
`)
