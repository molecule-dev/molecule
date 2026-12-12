use std::{
    borrow::Cow,
    collections::{BTreeMap, HashMap},
    sync::Mutex,
    time::{Duration, Instant},
};

use md5::{Digest, Md5};
use memcache::{Client, CommandError, MemcacheError};
use molecule_api::cache::CacheError;
use serde_json::Value;

use super::GET_BATCH_SIZE;

const VERSION_TTL: Duration = Duration::from_secs(30);

pub(super) struct Clients {
    connections: Vec<Client>,
    ring: Vec<(u32, usize)>,
}

impl Clients {
    pub(super) fn single(client: Client) -> Self {
        Self {
            connections: vec![client],
            ring: Vec::new(),
        }
    }

    pub(super) fn sharded(connections: Vec<Client>, labels: &[&str]) -> Self {
        // node-memcached 2.2 uses the default Ketama ring. MD5 is only for routing.
        let mut ring = Vec::with_capacity(labels.len() * 160);
        for (index, label) in labels.iter().enumerate() {
            for point in 0..40 {
                let digest = Md5::digest(format!("{label}-{point}"));
                for word in digest.chunks_exact(4) {
                    ring.push((hash_word(word), index));
                }
            }
        }
        ring.sort_by_key(|&(point, _)| point);
        Self { connections, ring }
    }

    fn node(&self, key: &str) -> usize {
        if self.ring.is_empty() {
            return 0;
        }
        let hash = hash_word(&Md5::digest(key.as_bytes())[..4]);
        let index = self.ring.partition_point(|&(point, _)| point < hash);
        self.ring[index % self.ring.len()].1
    }

    fn for_key(&self, key: &str) -> &Client {
        &self.connections[self.node(key)]
    }

    fn gets(&self, keys: &[&str]) -> Result<HashMap<String, Vec<u8>>, CacheError> {
        let mut by_node: BTreeMap<_, Vec<_>> = BTreeMap::new();
        for &key in keys {
            by_node
                .entry(self.node(key))
                .or_default()
                .push(wire_key(key));
        }
        let mut values = HashMap::new();
        for (node, keys) in by_node {
            let keys = keys.iter().map(AsRef::as_ref).collect::<Vec<_>>();
            values.extend(self.connections[node].gets(&keys).map_err(unavailable)?);
        }
        Ok(values)
    }

    pub(super) fn ping(&self) -> Result<(), CacheError> {
        for client in &self.connections {
            client.version().map_err(unavailable)?;
        }
        Ok(())
    }
}

fn hash_word(word: &[u8]) -> u32 {
    u32::from_le_bytes([word[0], word[1], word[2], word[3]])
}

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
        clients: &Clients,
        cached: &mut Option<(u64, Instant)>,
    ) -> Result<u64, CacheError> {
        let now = Instant::now();
        if let Some((version, fetched_at)) = *cached
            && now.duration_since(fetched_at) < VERSION_TTL
        {
            return Ok(version);
        }
        let client = clients.for_key(&self.version_key);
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

    fn prefix(&self, clients: &Clients) -> Result<String, CacheError> {
        let mut cached = self.version.lock().map_err(|_| CacheError::Unavailable)?;
        let version = self.version(clients, &mut cached)?;
        Ok(format!("{}v{version}:", self.key_prefix))
    }

    pub(super) fn read(
        &self,
        clients: &Clients,
        keys: Vec<String>,
    ) -> Result<BTreeMap<String, Value>, CacheError> {
        let prefix = self.prefix(clients)?;
        let physical_keys = keys
            .iter()
            .map(|key| data_key(&prefix, key))
            .collect::<Result<Vec<_>, _>>()?;
        let physical_keys = physical_keys.iter().map(String::as_str).collect::<Vec<_>>();
        let mut raw = HashMap::new();
        for batch in physical_keys.chunks(GET_BATCH_SIZE) {
            raw.extend(clients.gets(batch)?);
        }
        Ok(keys
            .into_iter()
            .zip(physical_keys)
            .filter_map(|(key, physical)| {
                let raw = raw.remove(wire_key(physical).as_ref())?;
                let text = String::from_utf8_lossy(&raw);
                let text = text.replace("\\\r", "\r").replace("\\\n", "\n");
                let value = serde_json::from_str(&text).unwrap_or(Value::String(text));
                Some((key, value))
            })
            .collect())
    }

    pub(super) fn set(
        &self,
        clients: &Clients,
        key: &str,
        value: &Value,
        tags: &[String],
        ttl: u32,
    ) -> Result<(), CacheError> {
        let prefix = self.prefix(clients)?;
        let full_key = data_key(&prefix, key)?;
        let index = tag_index(&prefix, key)?;
        let tag_keys = tags
            .iter()
            .map(|tag| tag_log(&prefix, tag))
            .collect::<Result<Vec<_>, _>>()?;
        let body = serde_json::to_string(value).map_err(|_| CacheError::InvalidEncoding)?;
        detach(clients, &prefix, &full_key, &index)?;
        clients
            .for_key(&full_key)
            .set(wire_key(&full_key).as_ref(), body, ttl)
            .map_err(unavailable)?;
        if !tags.is_empty() {
            let member = format!("{full_key}{WIRE_LINE_END}");
            for tag_key in tag_keys {
                append_member(
                    clients.for_key(&tag_key),
                    wire_key(&tag_key).as_ref(),
                    &member,
                )?;
            }
            clients
                .for_key(&index)
                .set(
                    wire_key(&index).as_ref(),
                    format!("{}{WIRE_LINE_END}", tags.join(WIRE_LINE_END)),
                    ttl,
                )
                .map_err(unavailable)?;
        }
        Ok(())
    }

    pub(super) fn delete(&self, clients: &Clients, key: &str) -> Result<bool, CacheError> {
        let prefix = self.prefix(clients)?;
        let full_key = data_key(&prefix, key)?;
        detach(clients, &prefix, &full_key, &tag_index(&prefix, key)?)?;
        clients
            .for_key(&full_key)
            .delete(wire_key(&full_key).as_ref())
            .map_err(unavailable)
    }

    pub(super) fn invalidate(&self, clients: &Clients, tag: &str) -> Result<(), CacheError> {
        let prefix = self.prefix(clients)?;
        let tag_key = tag_log(&prefix, tag)?;
        let client = clients.for_key(&tag_key);
        let tag_key = wire_key(&tag_key);
        if let Some(log) = client
            .get::<String>(tag_key.as_ref())
            .map_err(unavailable)?
        {
            for member in wire_lines(&log) {
                if member
                    .strip_prefix(&prefix)
                    .is_some_and(|key| data_key(&prefix, key).is_ok())
                {
                    clients
                        .for_key(member)
                        .delete(wire_key(member).as_ref())
                        .map_err(unavailable)?;
                }
            }
        }
        client.delete(tag_key.as_ref()).map_err(unavailable)?;
        Ok(())
    }

    pub(super) fn clear(&self, clients: &Clients) -> Result<(), CacheError> {
        let mut cached = self.version.lock().map_err(|_| CacheError::Unavailable)?;
        let previous = self.version(clients, &mut cached)?;
        let client = clients.for_key(&self.version_key);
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

fn check_logical_key(value: &str) -> Result<(), CacheError> {
    if value.is_empty()
        || (value.len() > 250 && value.encode_utf16().count() <= 250)
        || value.bytes().any(|byte| byte <= b' ' || byte == 127)
    {
        return Err(CacheError::InvalidNamespace);
    }
    Ok(())
}

fn wire_key(logical: &str) -> Cow<'_, str> {
    // node-memcached routes using the original key and hashes oversized keys only on the wire.
    if logical.len() > 250 && logical.encode_utf16().count() > 250 {
        Cow::Owned(format!("{:x}", Md5::digest(logical)))
    } else {
        Cow::Borrowed(logical)
    }
}

fn data_key(prefix: &str, key: &str) -> Result<String, CacheError> {
    if key.starts_with("_tag:") || key.starts_with("_tags:") {
        return Err(CacheError::InvalidNamespace);
    }
    let full_key = format!("{prefix}{key}");
    check_logical_key(&full_key)?;
    Ok(full_key)
}

fn tag_index(prefix: &str, key: &str) -> Result<String, CacheError> {
    let index = format!("{prefix}_tags:{key}");
    check_logical_key(&index)?;
    Ok(index)
}

fn tag_log(prefix: &str, tag: &str) -> Result<String, CacheError> {
    let log = format!("{prefix}_tag:{tag}");
    check_logical_key(&log)?;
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

fn detach(clients: &Clients, prefix: &str, full_key: &str, index: &str) -> Result<(), CacheError> {
    let client = clients.for_key(index);
    let index = wire_key(index);
    if let Some(tags) = client.get::<String>(index.as_ref()).map_err(unavailable)? {
        for tag in wire_lines(&tags).filter(|tag| !tag.is_empty()) {
            let key = tag_log(prefix, tag)?;
            prune(clients.for_key(&key), wire_key(&key).as_ref(), full_key)?;
        }
        client.delete(index.as_ref()).map_err(unavailable)?;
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
