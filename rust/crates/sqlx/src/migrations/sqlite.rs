use std::{borrow::Cow, sync::OnceLock};

use regex_lite::Regex;

use super::{Dialect, mask};

const UTC_NOW: &str = "(strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))";
const UUID: &str = "(lower(hex(randomblob(4)) || '-' || hex(randomblob(2)) || '-' ||\
    '4' || substr(hex(randomblob(2)), 2) || '-' || substr('89ab', 1 + (random() & 3), 1) ||\
    substr(hex(randomblob(2)), 2) || '-' || hex(randomblob(6))))";

/// Translate the default expressions, type casts, and index methods used in shared setup SQL.
pub(super) fn translate(sql: &str) -> Cow<'_, str> {
    static CONSTRUCTS: OnceLock<Regex> = OnceLock::new();
    let constructs = CONSTRUCTS.get_or_init(|| Regex::new(concat!(
        r"(?i)\bDEFAULT\s*\(?\s*(?<timestamp>CURRENT_TIMESTAMP)\b",
        r"|(?<uuid>\b(?:public\.)?(?:gen_random_uuid|uuid_generate_v4)\s*\(\s*\))",
        r"|(?<now>\b(?:public\.)?now\s*\(\s*\))",
        r"|::\s*(?:jsonb?|uuid|text|timestamptz|timestamp|date|smallint|integer|bigint|int|boolean|float[48]|numeric)\b",
        r"|\bUSING\s+(?:BTREE|GIN|GIST|HASH|BRIN|SPGIST)\b",
    )).expect("fixed SQLite compatibility patterns"));
    let masked = mask(sql, Dialect::Sqlite);
    let mut output = String::new();
    let mut cursor = 0;
    for captures in constructs.captures_iter(&masked) {
        let (matched, replacement) = if let Some(timestamp) = captures.name("timestamp") {
            (timestamp, UTC_NOW)
        } else if let Some(uuid) = captures.name("uuid") {
            (uuid, UUID)
        } else if let Some(now) = captures.name("now") {
            (now, UTC_NOW)
        } else {
            (
                captures
                    .get(0)
                    .expect("complete SQLite compatibility match"),
                "",
            )
        };
        output.push_str(&sql[cursor..matched.start()]);
        output.push_str(replacement);
        cursor = matched.end();
    }
    if cursor == 0 {
        Cow::Borrowed(sql)
    } else {
        output.push_str(&sql[cursor..]);
        Cow::Owned(output)
    }
}
