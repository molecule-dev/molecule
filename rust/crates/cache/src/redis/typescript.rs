use molecule_api::cache::CacheError;
use redis::{Script, aio::ConnectionManager};

const TAGS: &str = r#"
local function read_tags(index)
    local value = redis.pcall('GET', index)
    if type(value) == 'string' then
        local ok, tags = pcall(cjson.decode, value)
        if ok and type(tags) == 'table' then return tags end
    end
    return {}
end

local function detach(prefix, key, index, tags)
    for _, tag in ipairs(tags) do
        if type(tag) == 'string' then
            -- A malformed old tag set must not prevent removing a valid cache entry.
            redis.pcall('SREM', prefix .. '_tag:' .. tag, key)
        end
    end
    redis.call('DEL', index)
end
"#;

pub(super) async fn set(
    connection: &mut ConnectionManager,
    prefix: &str,
    key: &str,
    ttl: i64,
    body: Vec<u8>,
    tags: &[String],
) -> Result<(), CacheError> {
    let encoded_tags = serde_json::to_string(tags).map_err(|_| CacheError::InvalidEncoding)?;
    let script = Script::new(&format!(
        "{TAGS}{}",
        r#"
        local prefix, key, ttl, body, encoded = unpack(ARGV)
        local previous = read_tags(KEYS[2])
        local next_tags = cjson.decode(encoded)
        for _, tag in ipairs(next_tags) do
            local kind = redis.call('TYPE', prefix .. '_tag:' .. tag).ok
            if kind ~= 'set' and kind ~= 'none' then
                return redis.error_reply('WRONGTYPE cache tag key is not a set')
            end
        end
        if ttl == '0' then
            redis.call('SET', KEYS[1], body)
        else
            redis.call('SET', KEYS[1], body, 'PX', ttl)
        end
        detach(prefix, key, KEYS[2], previous)
        for _, tag in ipairs(next_tags) do
            redis.call('SADD', prefix .. '_tag:' .. tag, key)
        end
        if #next_tags > 0 then
            if ttl == '0' then
                redis.call('SET', KEYS[2], encoded)
            else
                redis.call('SET', KEYS[2], encoded, 'PX', ttl)
            end
        end
        return 1
        "#
    ));
    script
        .key(format!("{prefix}{key}"))
        .key(format!("{prefix}_tags:{key}"))
        .arg(prefix)
        .arg(key)
        .arg(ttl)
        .arg(body)
        .arg(encoded_tags)
        .invoke_async(connection)
        .await
        .map_err(|_| CacheError::Unavailable)
}

pub(super) async fn delete_many(
    connection: &mut ConnectionManager,
    prefix: &str,
    keys: &[&str],
) -> Result<usize, CacheError> {
    let script = Script::new(&format!(
        "{TAGS}{}",
        r#"
        local deleted = 0
        for i = 2, #ARGV do
            local key = ARGV[i]
            local data = KEYS[(i - 2) * 2 + 1]
            local index = KEYS[(i - 2) * 2 + 2]
            detach(ARGV[1], key, index, read_tags(index))
            deleted = deleted + redis.call('DEL', data)
        end
        return deleted
        "#
    ));
    let mut call = script.prepare_invoke();
    call.arg(prefix);
    for key in keys {
        call.key(format!("{prefix}{key}"))
            .key(format!("{prefix}_tags:{key}"))
            .arg(key);
    }
    call.invoke_async(connection)
        .await
        .map_err(|_| CacheError::Unavailable)
}

pub(super) async fn invalidate(
    connection: &mut ConnectionManager,
    prefix: &str,
    physical_tag: &str,
    tag: &str,
) -> Result<(), CacheError> {
    let script = Script::new(&format!(
        "{TAGS}{}",
        r#"
        local prefix, current = unpack(ARGV)
        for _, key in ipairs(redis.call('SMEMBERS', KEYS[1])) do
            if string.sub(key, 1, 5) ~= '_tag:' and string.sub(key, 1, 6) ~= '_tags:' then
                local index = prefix .. '_tags:' .. key
                local tags = read_tags(index)
                for _, tag in ipairs(tags) do
                    if tag == current then
                        detach(prefix, key, index, tags)
                        redis.call('DEL', prefix .. key)
                        break
                    end
                end
            end
        end
        redis.call('DEL', KEYS[1])
        return 1
        "#
    ));
    script
        .key(physical_tag)
        .arg(prefix)
        .arg(tag)
        .invoke_async(connection)
        .await
        .map_err(|_| CacheError::Unavailable)
}
