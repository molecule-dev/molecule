use std::{borrow::Cow, ops::Range, sync::OnceLock};

use regex_lite::Regex;

use super::{Dialect, mask, mask_tokens};

mod ownership;
pub(crate) use ownership::{TableOwnership, reconcile};

const UTC_NOW: &str = "(strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))";
const UUID: &str = "(lower(hex(randomblob(4)) || '-' || hex(randomblob(2)) || '-' ||\
    '4' || substr(hex(randomblob(2)), 2) || '-' || substr('89ab', 1 + (random() & 3), 1) ||\
    substr(hex(randomblob(2)), 2) || '-' || hex(randomblob(6))))";
const IDENTIFIER: &str = r#""(?:[^"]|"")*"|`(?:[^`]|``)*`|\[[^\]]*\]|[A-Z_][A-Z0-9_$]*"#;

pub(crate) async fn apply(
    connection: &mut sqlx::SqliteConnection,
    sql: &str,
) -> Result<(), sqlx::Error> {
    let sql = translate(sql);
    let mut cursor = 0;
    for alter in conditional_columns(&sql) {
        execute(connection, &sql[cursor..alter.statement.start]).await?;
        let (columns, matching): (i64, i64) = sqlx::query_as(
            "SELECT COUNT(*), COUNT(CASE WHEN name = $2 COLLATE NOCASE THEN 1 END) \
             FROM pragma_table_xinfo($1)",
        )
        .bind(&alter.table)
        .bind(&alter.column)
        .fetch_one(&mut *connection)
        .await?;
        let satisfied = if alter.add {
            matching != 0
        } else {
            columns != 0 && matching == 0
        };
        if !satisfied {
            let statement = format!(
                "{}{}",
                &sql[alter.statement.start..alter.condition.start],
                &sql[alter.condition.end..alter.statement.end]
            );
            execute(connection, &statement).await?;
        }
        cursor = alter.statement.end;
    }
    execute(connection, &sql[cursor..]).await
}

async fn execute(connection: &mut sqlx::SqliteConnection, sql: &str) -> Result<(), sqlx::Error> {
    if !sql.trim().is_empty() {
        sqlx::Executor::execute(connection, sqlx::raw_sql(sql)).await?;
    }
    Ok(())
}

struct ConditionalColumn<'a> {
    statement: Range<usize>,
    condition: Range<usize>,
    table: Cow<'a, str>,
    column: Cow<'a, str>,
    add: bool,
}

fn conditional_columns(sql: &str) -> Vec<ConditionalColumn<'_>> {
    static ALTER: OnceLock<Regex> = OnceLock::new();
    let alter = ALTER.get_or_init(|| {
        Regex::new(&format!(
            r"(?i)^\s*ALTER\s+TABLE\s+(?<table>{IDENTIFIER})\s+(?<action>ADD|DROP)\s+COLUMN\s+(?<condition>IF\s+(?<not>NOT\s+)?EXISTS)\s+(?<column>{IDENTIFIER})"
        ))
        .expect("fixed SQLite conditional ALTER pattern")
    });
    let boundaries = mask(sql, Dialect::Sqlite);
    let tokens = mask_tokens(sql, Dialect::Sqlite, true);
    let mut offset = 0;
    boundaries
        .split_inclusive(';')
        .filter_map(|statement| {
            let start = offset;
            offset += statement.len();
            let matched = alter.captures(&tokens[start..offset])?;
            let add = matched["action"].eq_ignore_ascii_case("ADD");
            if add != matched.name("not").is_some() {
                return None;
            }
            let range = |group| {
                let matched = matched.name(group).expect("required SQLite ALTER capture");
                start + matched.start()..start + matched.end()
            };
            Some(ConditionalColumn {
                statement: start..offset,
                condition: range("condition"),
                table: identifier(&sql[range("table")]),
                column: identifier(&sql[range("column")]),
                add,
            })
        })
        .collect()
}

fn identifier(value: &str) -> Cow<'_, str> {
    match value.as_bytes()[0] {
        b'"' => Cow::Owned(value[1..value.len() - 1].replace("\"\"", "\"")),
        b'`' => Cow::Owned(value[1..value.len() - 1].replace("``", "`")),
        b'[' => Cow::Borrowed(&value[1..value.len() - 1]),
        _ => Cow::Borrowed(value),
    }
}

/// Translate the default expressions, type casts, and index methods used in shared setup SQL.
fn translate(sql: &str) -> Cow<'_, str> {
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
