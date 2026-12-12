local generation, sequence, jobs, ids, available, leased, receipts, attempts = unpack(KEYS)
local action = ARGV[1]
local current = redis.call('GET', generation)

if action == 'open' then
    if not current then
        redis.call('SET', generation, ARGV[2])
        return ARGV[2]
    end
    return current
end

if action == 'delete' then
    redis.call('DEL', unpack(KEYS))
    return 1
end

if not current or current ~= ARGV[2] then
    return false
end

if action == 'purge' then
    redis.call('DEL', sequence, jobs, ids, available, leased, receipts, attempts)
    return 1
end

if action == 'size' then
    return redis.call('HLEN', jobs)
end

local time = redis.call('TIME')
local now = tonumber(time[1]) * 1000 + math.floor(tonumber(time[2]) / 1000)

local function enqueue(id, body, delay)
    local present = redis.call('HGET', ids, id)
    if present then
        return id
    end
    local slot = string.format('%016.0f', redis.call('INCR', sequence))
    redis.call('HSET', jobs, slot, body)
    redis.call('HSET', ids, id, slot)
    redis.call('ZADD', available, now + delay, slot)
    return id
end

if action == 'send' then
    return enqueue(ARGV[3], ARGV[4], tonumber(ARGV[5]))
end

if action == 'send-batch' then
    local result = {}
    for index = 3, #ARGV, 3 do
        table.insert(result, enqueue(ARGV[index], ARGV[index + 1], tonumber(ARGV[index + 2])))
    end
    return result
end

if action == 'receive' then
    for _, slot in ipairs(redis.call('ZRANGEBYSCORE', leased, '-inf', now, 'LIMIT', 0, 256)) do
        redis.call('ZREM', leased, slot)
        redis.call('HDEL', receipts, slot)
        redis.call('ZADD', available, now, slot)
    end
    local result = {}
    for _, slot in ipairs(redis.call('ZRANGEBYSCORE', available, '-inf', now, 'LIMIT', 0, tonumber(ARGV[3]))) do
        redis.call('ZREM', available, slot)
        local body = redis.call('HGET', jobs, slot)
        if body then
            redis.call('ZADD', leased, now + tonumber(ARGV[4]), slot)
            redis.call('HSET', receipts, slot, ARGV[5])
            table.insert(result, {slot, body, redis.call('HINCRBY', attempts, slot, 1)})
        end
    end
    return result
end

if action == 'settle' then
    local slot, token, id, disposition = ARGV[3], ARGV[4], ARGV[5], ARGV[6]
    local deadline = redis.call('ZSCORE', leased, slot)
    local receipt = redis.call('HGET', receipts, slot)
    if not deadline or tonumber(deadline) <= now or receipt ~= token then
        return 0
    end
    redis.call('ZREM', leased, slot)
    redis.call('HDEL', receipts, slot)
    if disposition == 'retry' then
        redis.call('ZADD', available, now + tonumber(ARGV[7]), slot)
    else
        redis.call('HDEL', attempts, slot)
        redis.call('HDEL', jobs, slot)
        redis.call('HDEL', ids, id)
    end
    return 1
end

return redis.error_reply('invalid queue operation')
