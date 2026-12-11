//! PostgreSQL-to-DuckDB DDL lexing, capability declaration, and migration translation.

use std::{collections::BTreeMap, error::Error, fmt};

use molecule_api::database::sql_compatibility::{
    SqlCapabilities, SqlCapability, SqlCompatibilityIssue, SqlCompatibilityIssueKind, SqlFeature,
    SqlSupport,
};

/// One SQL statement located in a migration script.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct SqlStatement {
    pub text: String,
    pub start: usize,
    pub end: usize,
}

/// A `CREATE [UNIQUE] INDEX` statement split into the slices rewritten for DuckDB.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ParsedCreateIndex {
    pub unique: bool,
    pub prefix: String,
    pub columns: String,
    pub after_close: String,
    pub predicate: Option<String>,
    pub after_predicate: Option<String>,
    pub options_before_where: String,
}

/// Error returned when PostgreSQL DDL requires a construct DuckDB cannot reproduce faithfully.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct UnsupportedSqlFeature {
    pub issue: SqlCompatibilityIssue,
}

impl UnsupportedSqlFeature {
    pub fn feature(&self) -> SqlFeature {
        self.issue.feature
    }

    pub fn detail(&self) -> &str {
        &self.issue.detail
    }

    pub fn source_name(&self) -> Option<&str> {
        self.issue.source.as_deref()
    }
}

impl fmt::Display for UnsupportedSqlFeature {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str(&self.issue.message)
    }
}

impl Error for UnsupportedSqlFeature {}

/// Error returned by `translate_ddl_to_duckdb`.
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum TranslateError {
    UnsupportedFeature(UnsupportedSqlFeature),
    UnsupportedIndexOptions(String),
}

impl fmt::Display for TranslateError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::UnsupportedFeature(err) => err.fmt(formatter),
            Self::UnsupportedIndexOptions(options) => write!(
                formatter,
                "DuckDB: index options are not supported (\"{options}\") — remove them from the index or use a database that supports them."
            ),
        }
    }
}

impl Error for TranslateError {}

/// DuckDB's SQL capability declaration matching `@molecule/api-database-duckdb`.
pub fn sql_capabilities() -> SqlCapabilities {
    BTreeMap::from([
        (
            SqlFeature::FkReferentialAction,
            SqlCapability {
                support: SqlSupport::Unsupported,
                note: Some(
                    "DuckDB rejects ON DELETE and ON UPDATE CASCADE, SET NULL and SET DEFAULT at parse time and has no triggers, so a cascading or nulling delete cannot be reproduced. Select a database provider that enforces referential actions, or remove the resource whose schema needs them."
                        .to_owned(),
                ),
            },
        ),
        (
            SqlFeature::PartialIndex,
            SqlCapability {
                support: SqlSupport::Translated,
                note: Some(
                    "Applied as a full index on the same columns. The WHERE clause only narrows which rows the index covers, so query results are identical without it."
                        .to_owned(),
                ),
            },
        ),
        (
            SqlFeature::UniquePartialIndex,
            SqlCapability {
                support: SqlSupport::Translated,
                note: Some(
                    "Applied as a UNIQUE index over CASE WHEN <predicate> THEN <column> END for each indexed column. Rows outside the predicate get NULL keys, which DuckDB keeps distinct, so exactly the rows PostgreSQL would constrain are constrained."
                        .to_owned(),
                ),
            },
        ),
    ])
}

/// Mask comments, string literals, dollar-quoted strings, and quoted identifier interiors with
/// ASCII spaces while preserving exact byte offsets.
pub fn mask_sql(text: &str) -> String {
    let bytes = text.as_bytes();
    let mut out = vec![b' '; bytes.len()];
    let mut i = 0usize;
    while i < bytes.len() {
        let b = bytes[i];
        if b == b'-' && bytes.get(i + 1) == Some(&b'-') {
            i += 2;
            while i < bytes.len() && bytes[i] != b'\n' && bytes[i] != b'\r' {
                i += 1;
            }
            continue;
        }
        if b == b'/' && bytes.get(i + 1) == Some(&b'*') {
            i += 2;
            let mut depth = 1usize;
            while depth > 0 && i < bytes.len() {
                if bytes[i] == b'/' && bytes.get(i + 1) == Some(&b'*') {
                    depth += 1;
                    i += 2;
                } else if bytes[i] == b'*' && bytes.get(i + 1) == Some(&b'/') {
                    depth -= 1;
                    i += 2;
                } else {
                    i += 1;
                }
            }
            continue;
        }
        if b == b'\'' || b == b'"' {
            let start = i;
            let quote = b;
            let escaped = quote == b'\''
                && start >= 1
                && matches!(bytes[start - 1], b'e' | b'E')
                && (start < 2 || !is_ident_byte(bytes[start - 2]));
            i += 1;
            while i < bytes.len() {
                let next = bytes[i];
                i += 1;
                if escaped && next == b'\\' {
                    if i < bytes.len() {
                        i += 1;
                    }
                } else if next == quote {
                    if bytes.get(i) == Some(&quote) {
                        i += 1;
                    } else {
                        break;
                    }
                }
            }
            if quote == b'"' {
                out[start] = b'"';
                if i > start + 1 && bytes[i - 1] == b'"' {
                    out[i - 1] = b'"';
                }
            }
            continue;
        }
        if b == b'$' && (i == 0 || !is_ident_byte(bytes[i - 1])) {
            if let Some(tag_len) = dollar_quote_len(&bytes[i..]) {
                let tag = &bytes[i..i + tag_len];
                i += tag_len;
                if let Some(rel) = find_bytes(&bytes[i..], tag) {
                    i += rel + tag_len;
                } else {
                    i = bytes.len();
                }
                continue;
            }
        }
        out[i] = b;
        i += 1;
    }
    String::from_utf8(out).expect("masking preserves UTF-8 boundaries")
}

/// Split SQL into statements at unmasked semicolons, preserving exact byte slices and offsets.
pub fn split_sql_statements(sql: &str) -> Vec<SqlStatement> {
    let masked = mask_sql(sql);
    let mut statements = Vec::new();
    let mut start = 0usize;
    for (idx, byte) in masked.bytes().enumerate() {
        if byte == b';' {
            let end = idx + 1;
            statements.push(SqlStatement {
                text: sql[start..end].to_owned(),
                start,
                end,
            });
            start = end;
        }
    }
    if start < sql.len() {
        statements.push(SqlStatement {
            text: sql[start..].to_owned(),
            start,
            end: sql.len(),
        });
    }
    statements
}

/// Split an index column/expression list on top-level commas outside parentheses/strings.
pub fn split_sql_columns(columns: &str) -> Vec<String> {
    let masked = mask_sql(columns);
    let mut parts = Vec::new();
    let mut depth = 0usize;
    let mut start = 0usize;
    for (idx, byte) in masked.bytes().enumerate() {
        match byte {
            b'(' => depth += 1,
            b')' => depth = depth.saturating_sub(1),
            b',' if depth == 0 => {
                let part = columns[start..idx].trim();
                if !part.is_empty() {
                    parts.push(part.to_owned());
                }
                start = idx + 1;
            }
            _ => {}
        }
    }
    let tail = columns[start..].trim();
    if !tail.is_empty() {
        parts.push(tail.to_owned());
    }
    parts
}

/// Parse a `CREATE [UNIQUE] INDEX` statement into the pieces rewritten for DuckDB.
pub fn parse_create_index_statement(statement: &str) -> Option<ParsedCreateIndex> {
    let masked = mask_sql(statement);
    let bytes = masked.as_bytes();
    let mut cursor = skip_ws(bytes, 0);
    cursor = consume_keyword(bytes, cursor, "CREATE")?;
    cursor = skip_ws_required(bytes, cursor)?;
    let unique = if let Some(after) = consume_keyword(bytes, cursor, "UNIQUE") {
        cursor = skip_ws_required(bytes, after)?;
        true
    } else {
        false
    };
    cursor = consume_keyword(bytes, cursor, "INDEX")?;
    cursor = skip_ws_required(bytes, cursor)?;
    if let Some(after_if) = consume_keyword(bytes, cursor, "IF") {
        let after_if = skip_ws_required(bytes, after_if)?;
        let after_not = consume_keyword(bytes, after_if, "NOT")?;
        let after_not = skip_ws_required(bytes, after_not)?;
        let after_exists = consume_keyword(bytes, after_not, "EXISTS")?;
        cursor = skip_ws_required(bytes, after_exists)?;
    }
    cursor = consume_identifier(bytes, cursor, false)?;
    cursor = skip_ws_required(bytes, cursor)?;
    cursor = consume_keyword(bytes, cursor, "ON")?;
    cursor = skip_ws_required(bytes, cursor)?;
    cursor = consume_table_name(bytes, cursor)?;
    let head_end = skip_ws(bytes, cursor);

    cursor = head_end;
    let has_using = if let Some(after_using) = consume_keyword(bytes, cursor, "USING") {
        let after_ws = skip_ws_required(bytes, after_using)?;
        let after_method = consume_plain_word(bytes, after_ws)?;
        cursor = skip_ws(bytes, after_method);
        true
    } else {
        false
    };

    if bytes.get(cursor) != Some(&b'(') {
        return None;
    }
    let close_at = matching_paren(bytes, cursor)?;
    let before_paren = if has_using {
        &statement[..head_end]
    } else {
        &statement[..cursor]
    };
    let prefix = format!("{before_paren}(");
    let columns = statement[cursor + 1..close_at].to_owned();
    let after_close = statement[close_at + 1..].to_owned();
    let masked_after_close = &masked[close_at + 1..];

    let Some(where_offset) = find_keyword_offset(masked_after_close.as_bytes(), "WHERE") else {
        return Some(ParsedCreateIndex {
            unique,
            prefix,
            columns,
            after_close,
            predicate: None,
            after_predicate: None,
            options_before_where: String::new(),
        });
    };

    let where_abs = close_at + 1 + where_offset;
    let predicate_start = where_abs + "WHERE".len();
    let predicate_end = trailing_semicolon_offset(statement).unwrap_or(statement.len());
    Some(ParsedCreateIndex {
        unique,
        prefix,
        columns,
        after_close,
        predicate: Some(statement[predicate_start..predicate_end].trim().to_owned()),
        after_predicate: Some(statement[predicate_end..].to_owned()),
        options_before_where: statement[close_at + 1..where_abs].trim().to_owned(),
    })
}

/// Return all unsupported `ON DELETE/UPDATE CASCADE | SET NULL | SET DEFAULT` clauses in source order.
pub fn referential_actions_in(statement: &str) -> Vec<String> {
    let masked = mask_sql(statement);
    let tokens = scan_words(masked.as_bytes());
    let mut actions = Vec::new();
    let mut i = 0usize;
    while i + 2 < tokens.len() {
        if tokens[i].eq_ignore_ascii_case("ON")
            && (tokens[i + 1].eq_ignore_ascii_case("DELETE")
                || tokens[i + 1].eq_ignore_ascii_case("UPDATE"))
        {
            let event = tokens[i + 1].to_ascii_uppercase();
            if tokens[i + 2].eq_ignore_ascii_case("CASCADE") {
                actions.push(format!("ON {event} CASCADE"));
                i += 3;
                continue;
            }
            if tokens[i + 2].eq_ignore_ascii_case("SET")
                && i + 3 < tokens.len()
                && (tokens[i + 3].eq_ignore_ascii_case("NULL")
                    || tokens[i + 3].eq_ignore_ascii_case("DEFAULT"))
            {
                let target = tokens[i + 3].to_ascii_uppercase();
                actions.push(format!("ON {event} SET {target}"));
                i += 4;
                continue;
            }
        }
        i += 1;
    }
    actions
}

/// Translate PostgreSQL-dialect DDL into DuckDB-compatible DDL, or return a typed refusal when
/// DuckDB cannot reproduce the statement's semantics.
pub fn translate_ddl_to_duckdb(sql: &str, source: Option<&str>) -> Result<String, TranslateError> {
    let capabilities = sql_capabilities();
    let fk_capability = capabilities.get(&SqlFeature::FkReferentialAction);
    if fk_capability.is_none_or(|cap| cap.support == SqlSupport::Unsupported) {
        for statement in split_sql_statements(sql) {
            if let Some(detail) = referential_actions_in(&statement.text).into_iter().next() {
                let source_suffix = source.map(|name| format!(" in {name}")).unwrap_or_default();
                let note_suffix = fk_capability
                    .and_then(|cap| cap.note.as_deref())
                    .map(|note| format!(" — {note}"))
                    .unwrap_or_else(|| ".".to_owned());
                return Err(TranslateError::UnsupportedFeature(UnsupportedSqlFeature {
                    issue: SqlCompatibilityIssue {
                        kind: SqlCompatibilityIssueKind::Unsupported,
                        feature: SqlFeature::FkReferentialAction,
                        detail: detail.clone(),
                        statement: statement.text.trim().to_owned(),
                        source: source.map(str::to_owned),
                        message: format!(
                            "DuckDB cannot apply {detail}{source_suffix}{note_suffix}"
                        ),
                    },
                }));
            }
        }
    }

    let mut ddl = String::with_capacity(sql.len());
    let mut cursor = 0usize;
    for statement in split_sql_statements(sql) {
        ddl.push_str(&sql[cursor..statement.start]);
        ddl.push_str(&rewrite_index_statement(&statement.text)?);
        cursor = statement.end;
    }
    ddl.push_str(&sql[cursor..]);

    let masked = mask_sql(&ddl);
    let masked_bytes = masked.as_bytes();
    let mut rewritten = String::with_capacity(ddl.len());
    let mut last = 0usize;
    let mut i = 0usize;
    while i + 5 <= masked_bytes.len() {
        let prev_ok = i == 0 || !is_ident_byte(masked_bytes[i - 1]);
        let next_ok = i + 5 == masked_bytes.len() || !is_ident_byte(masked_bytes[i + 5]);
        if prev_ok && next_ok && masked_bytes[i..i + 5].eq_ignore_ascii_case(b"jsonb") {
            rewritten.push_str(&ddl[last..i]);
            rewritten.push_str("json");
            i += 5;
            last = i;
        } else {
            i += 1;
        }
    }
    rewritten.push_str(&ddl[last..]);
    Ok(rewritten)
}

fn rewrite_index_statement(statement: &str) -> Result<String, TranslateError> {
    let Some(index) = parse_create_index_statement(statement) else {
        return Ok(statement.to_owned());
    };
    if !index.options_before_where.is_empty() {
        return Err(TranslateError::UnsupportedIndexOptions(
            index.options_before_where,
        ));
    }
    let Some(predicate) = index.predicate else {
        return Ok(format!(
            "{}{}){}",
            index.prefix, index.columns, index.after_close
        ));
    };
    let tail = index.after_predicate.as_deref().unwrap_or("");
    if !index.unique {
        return Ok(format!("{}{}){tail}", index.prefix, index.columns));
    }
    let columns = split_sql_columns(&index.columns)
        .into_iter()
        .map(|column| format!("(CASE WHEN ({predicate}) THEN ({column}) END)"))
        .collect::<Vec<_>>()
        .join(", ");
    Ok(format!("{}{columns}){tail}", index.prefix))
}

fn is_ident_byte(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_' || b == b'$' || b >= 0x80
}

fn dollar_quote_len(bytes: &[u8]) -> Option<usize> {
    if bytes.first() != Some(&b'$') {
        return None;
    }
    if bytes.get(1) == Some(&b'$') {
        return Some(2);
    }
    let first = *bytes.get(1)?;
    if !(first.is_ascii_alphabetic() || first == b'_') {
        return None;
    }
    let mut i = 2usize;
    while i < bytes.len() {
        let b = bytes[i];
        if b == b'$' {
            return Some(i + 1);
        }
        if !(b.is_ascii_alphanumeric() || b == b'_') {
            return None;
        }
        i += 1;
    }
    None
}

fn find_bytes(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    haystack
        .windows(needle.len())
        .position(|window| window == needle)
}

fn skip_ws(bytes: &[u8], mut i: usize) -> usize {
    while i < bytes.len() && bytes[i].is_ascii_whitespace() {
        i += 1;
    }
    i
}

fn skip_ws_required(bytes: &[u8], i: usize) -> Option<usize> {
    let next = skip_ws(bytes, i);
    (next > i).then_some(next)
}

fn consume_keyword(bytes: &[u8], i: usize, kw: &str) -> Option<usize> {
    let end = i + kw.len();
    if end > bytes.len() || !bytes[i..end].eq_ignore_ascii_case(kw.as_bytes()) {
        return None;
    }
    if end < bytes.len() && is_ident_byte(bytes[end]) {
        return None;
    }
    Some(end)
}

fn consume_plain_word(bytes: &[u8], i: usize) -> Option<usize> {
    let first = *bytes.get(i)?;
    if !(first.is_ascii_alphabetic() || first == b'_') {
        return None;
    }
    let mut end = i + 1;
    while end < bytes.len() && (bytes[end].is_ascii_alphanumeric() || bytes[end] == b'_') {
        end += 1;
    }
    Some(end)
}

fn consume_table_name(bytes: &[u8], i: usize) -> Option<usize> {
    let mut cursor = consume_identifier(bytes, i, false)?;
    while bytes.get(cursor) == Some(&b'.') {
        cursor = consume_identifier(bytes, cursor + 1, false)?;
    }
    Some(cursor)
}

fn consume_identifier(bytes: &[u8], i: usize, allow_dot: bool) -> Option<usize> {
    let first = *bytes.get(i)?;
    if first == b'"' {
        let mut end = i + 1;
        while end < bytes.len() {
            if bytes[end] == b'"' {
                end += 1;
                if bytes.get(end) == Some(&b'"') {
                    end += 1;
                    continue;
                }
                return Some(end);
            }
            end += 1;
        }
        return None;
    }
    if !(first.is_ascii_alphabetic() || first == b'_') {
        return None;
    }
    let mut end = i + 1;
    while end < bytes.len()
        && (bytes[end].is_ascii_alphanumeric()
            || matches!(bytes[end], b'_' | b'$' | b'-')
            || (allow_dot && bytes[end] == b'.'))
    {
        end += 1;
    }
    Some(end)
}

fn matching_paren(bytes: &[u8], open_at: usize) -> Option<usize> {
    let mut depth = 0usize;
    for (i, &b) in bytes.iter().enumerate().skip(open_at) {
        if b == b'(' {
            depth += 1;
        } else if b == b')' {
            depth -= 1;
            if depth == 0 {
                return Some(i);
            }
        }
    }
    None
}

fn find_keyword_offset(bytes: &[u8], kw: &str) -> Option<usize> {
    let len = kw.len();
    for i in 0..=bytes.len().saturating_sub(len) {
        let prev_ok = i == 0 || !is_ident_byte(bytes[i - 1]);
        let next_ok = i + len == bytes.len() || !is_ident_byte(bytes[i + len]);
        if prev_ok && next_ok && bytes[i..i + len].eq_ignore_ascii_case(kw.as_bytes()) {
            return Some(i);
        }
    }
    None
}

fn trailing_semicolon_offset(statement: &str) -> Option<usize> {
    let trimmed = statement.trim_end();
    trimmed
        .ends_with(';')
        .then(|| trimmed.len().saturating_sub(1))
}

fn scan_words(bytes: &[u8]) -> Vec<&str> {
    let mut words = Vec::new();
    let mut i = 0usize;
    while i < bytes.len() {
        if bytes[i].is_ascii_alphabetic() || bytes[i] == b'_' {
            let start = i;
            i += 1;
            while i < bytes.len() && (bytes[i].is_ascii_alphanumeric() || bytes[i] == b'_') {
                i += 1;
            }
            if let Ok(word) = std::str::from_utf8(&bytes[start..i]) {
                words.push(word);
            }
        } else {
            i += 1;
        }
    }
    words
}
