use std::{
    collections::{BTreeMap, HashMap},
    sync::Mutex,
    time::{Duration, Instant},
};

use memcache::{Client, CommandError, MemcacheError};
use molecule_api::cache::CacheError;
use serde_json::Value;

use super::GET_BATCH_SIZE;

const VERSION_TTL: Duration = Duration::from_secs(30);

pub(super) struct Namespace {
    key_prefix: String,
    version_key: String,
    version: Mutex<Option<(u64, Instant)>>,
}

impl Namespace {
    pub(super) fn new(key_prefix: &str) -> Result<Self, CacheError> {
        let version_key = format!("{key_prefix}__version__");
        check_token(key_prefix)?;
        check_token(&version_key)?;
        Ok(Self {
            key_prefix: key_prefix.to_owned(),
            version_key,
            version: Mutex::new(None),
        })
    }

    fn version(
        &self,
        client: &Client,
        cached: &mut Option<(u64, Instant)>,
    ) -> Result<u64, CacheError> {
        let now = Instant::now();
        if let Some((version, fetched_at)) = *cached
            && now.duration_since(fetched_at) < VERSION_TTL
        {
            return Ok(version);
        }
        let stored = client
            .get::<String>(&self.version_key)
            .map_err(unavailable)?;
        let version = match stored {
            Some(raw) => raw
                .trim()
                .parse::<u64>()
                .ok()
                .filter(|value| *value > 0)
                .unwrap_or(1),
            None => match client.add(&self.version_key, "1", 0) {
                Ok(()) => 1,
                Err(MemcacheError::CommandError(CommandError::KeyExists)) => client
                    .get::<u64>(&self.version_key)
                    .map_err(unavailable)?
                    .unwrap_or(1),
                Err(error) => return Err(unavailable(error)),
            },
        };
        *cached = Some((version, now));
        Ok(version)
    }

    fn prefix(&self, client: &Client) -> Result<String, CacheError> {
        let mut cached = self.version.lock().map_err(|_| CacheError::Unavailable)?;
        let version = self.version(client, &mut cached)?;
        Ok(format!("{}v{version}:", self.key_prefix))
    }

    pub(super) fn read(
        &self,
        client: &Client,
        keys: Vec<String>,
    ) -> Result<BTreeMap<String, Value>, CacheError> {
        let prefix = self.prefix(client)?;
        let physical_keys = keys
            .iter()
            .map(|key| data_key(&prefix, key))
            .collect::<Result<Vec<_>, _>>()?;
        let physical_keys = physical_keys.iter().map(String::as_str).collect::<Vec<_>>();
        let mut raw = HashMap::new();
        for batch in physical_keys.chunks(GET_BATCH_SIZE) {
            raw.extend(client.gets::<Vec<u8>>(batch).map_err(unavailable)?);
        }
        Ok(keys
            .into_iter()
            .zip(physical_keys)
            .filter_map(|(key, physical)| {
                let raw = raw.remove(physical)?;
                let text = String::from_utf8_lossy(&raw);
                let text = text.replace("\\\r", "\r").replace("\\\n", "\n");
                let value = serde_json::from_str(&text).unwrap_or(Value::String(text));
                Some((key, value))
            })
            .collect())
    }

    pub(super) fn set(
        &self,
        client: &Client,
        key: &str,
        value: &Value,
        tags: &[String],
        ttl: u32,
    ) -> Result<(), CacheError> {
        let prefix = self.prefix(client)?;
        let full_key = data_key(&prefix, key)?;
        let index = tag_index(&prefix, key)?;
        let tag_keys = tags
            .iter()
            .map(|tag| tag_log(&prefix, tag))
            .collect::<Result<Vec<_>, _>>()?;
        let body = serde_json::to_string(value).map_err(|_| CacheError::InvalidEncoding)?;
        detach(client, &prefix, &full_key, &index)?;
        client.set(&full_key, body, ttl).map_err(unavailable)?;
        if !tags.is_empty() {
            let member = format!("{full_key}{WIRE_LINE_END}");
            for tag_key in tag_keys {
                append_member(client, &tag_key, &member)?;
            }
            client
                .set(
                    &index,
                    format!("{}{WIRE_LINE_END}", tags.join(WIRE_LINE_END)),
                    ttl,
                )
                .map_err(unavailable)?;
        }
        Ok(())
    }

    pub(super) fn delete(&self, client: &Client, key: &str) -> Result<bool, CacheError> {
        let prefix = self.prefix(client)?;
        let full_key = data_key(&prefix, key)?;
        detach(client, &prefix, &full_key, &tag_index(&prefix, key)?)?;
        client.delete(&full_key).map_err(unavailable)
    }

    pub(super) fn invalidate(&self, client: &Client, tag: &str) -> Result<(), CacheError> {
        let prefix = self.prefix(client)?;
        let tag_key = tag_log(&prefix, tag)?;
        if let Some(log) = client.get::<String>(&tag_key).map_err(unavailable)? {
            for member in wire_lines(&log) {
                if member
                    .strip_prefix(&prefix)
                    .is_some_and(|key| data_key(&prefix, key).is_ok())
                {
                    client.delete(member).map_err(unavailable)?;
                }
            }
        }
        client.delete(&tag_key).map_err(unavailable)?;
        Ok(())
    }

    pub(super) fn clear(&self, client: &Client) -> Result<(), CacheError> {
        let mut cached = self.version.lock().map_err(|_| CacheError::Unavailable)?;
        let previous = self.version(client, &mut cached)?;
        for _ in 0..8 {
            let stored = client
                .get::<(u64, u32, Option<u64>)>(&self.version_key)
                .map_err(unavailable)?;
            let (base, cas) = stored.map_or((previous, None), |(version, _, cas)| {
                (version.max(previous), cas)
            });
            let next = base.checked_add(1).ok_or(CacheError::Unavailable)?;
            // Binary INCR creates a missing counter at zero. CAS also prevents a
            // concurrent TypeScript INCR from being overwritten by an old version.
            let updated = if let Some(cas) = cas {
                client
                    .cas(&self.version_key, next.to_string(), 0, cas)
                    .map_err(unavailable)?
            } else {
                match client.add(&self.version_key, next.to_string(), 0) {
                    Ok(()) => true,
                    Err(MemcacheError::CommandError(CommandError::KeyExists)) => false,
                    Err(error) => return Err(unavailable(error)),
                }
            };
            if updated {
                *cached = Some((next, Instant::now()));
                return Ok(());
            }
        }
        Err(CacheError::Unavailable)
    }
}

fn check_token(value: &str) -> Result<(), CacheError> {
    if value.is_empty()
        || value.len() > 250
        || value.bytes().any(|byte| byte <= b' ' || byte == 127)
    {
        return Err(CacheError::InvalidNamespace);
    }
    Ok(())
}

fn data_key(prefix: &str, key: &str) -> Result<String, CacheError> {
    if key.starts_with("_tag:") || key.starts_with("_tags:") {
        return Err(CacheError::InvalidNamespace);
    }
    let full_key = format!("{prefix}{key}");
    check_token(&full_key)?;
    Ok(full_key)
}

fn tag_index(prefix: &str, key: &str) -> Result<String, CacheError> {
    let index = format!("{prefix}_tags:{key}");
    check_token(&index)?;
    Ok(index)
}

fn tag_log(prefix: &str, tag: &str) -> Result<String, CacheError> {
    let log = format!("{prefix}_tag:{tag}");
    check_token(&log)?;
    Ok(log)
}

// node-memcached escapes each line break with a literal backslash on the wire.
const WIRE_LINE_END: &str = "\\\n";

fn wire_lines(value: &str) -> impl Iterator<Item = &str> {
    value
        .split_terminator('\n')
        .map(|line| line.strip_suffix('\\').unwrap_or(line))
}

fn append_member(client: &Client, tag_key: &str, member: &str) -> Result<(), CacheError> {
    match client.append(tag_key, member) {
        Ok(()) => return Ok(()),
        Err(MemcacheError::CommandError(
            CommandError::KeyNotFound | CommandError::Unknown(0x05),
        )) => {}
        Err(error) => return Err(unavailable(error)),
    }
    match client.add(tag_key, member, 0) {
        Ok(()) => Ok(()),
        Err(MemcacheError::CommandError(CommandError::KeyExists)) => {
            client.append(tag_key, member).map_err(unavailable)
        }
        Err(error) => Err(unavailable(error)),
    }
}

fn detach(client: &Client, prefix: &str, full_key: &str, index: &str) -> Result<(), CacheError> {
    if let Some(tags) = client.get::<String>(index).map_err(unavailable)? {
        for tag in wire_lines(&tags).filter(|tag| !tag.is_empty()) {
            prune(client, &tag_log(prefix, tag)?, full_key)?;
        }
        client.delete(index).map_err(unavailable)?;
    }
    Ok(())
}

fn prune(client: &Client, key: &str, member: &str) -> Result<(), CacheError> {
    for _ in 0..4 {
        let Some((log, _, Some(cas))) = client
            .get::<(String, u32, Option<u64>)>(key)
            .map_err(unavailable)?
        else {
            return Ok(());
        };
        let mut retained = String::with_capacity(log.len());
        for line in wire_lines(&log).filter(|line| !line.is_empty() && *line != member) {
            retained.push_str(line);
            retained.push_str(WIRE_LINE_END);
        }
        if retained == log || client.cas(key, retained, 0, cas).map_err(unavailable)? {
            return Ok(());
        }
    }
    Err(CacheError::Unavailable)
}

fn unavailable(_: MemcacheError) -> CacheError {
    CacheError::Unavailable
}
