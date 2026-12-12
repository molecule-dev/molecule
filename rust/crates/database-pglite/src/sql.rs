//! PostgreSQL-aware multi-statement SQL splitting and `exec()` execution.

use molecule_api::database::{
    Database, DatabaseError, ErrorKind, QueryResult, has_active_transaction, query_in_context,
};

/// Split a PostgreSQL SQL script into individual top-level statements separated by `;`.
///
/// Respects single-quoted strings (`'...'` and `E'...'`), double-quoted identifiers (`"..."`),
/// dollar-quoted strings (`$$...$$` and `$tag$...$tag$`), line comments (`--...`), and
/// arbitrarily nested block comments (`/* ... /* ... */ ... */`).
/// Empty or comment-only segments are omitted.
pub fn split_sql_statements(sql: &str) -> Vec<&str> {
    let bytes = sql.as_bytes();
    let len = bytes.len();
    let mut statements = Vec::new();
    let mut start = 0usize;
    let mut i = 0usize;

    while i < len {
        match bytes[i] {
            b';' => {
                let candidate = sql[start..i].trim();
                if has_executable_sql(candidate) {
                    statements.push(candidate);
                }
                i += 1;
                start = i;
            }
            b'\'' => {
                let escape_string = i > 0
                    && matches!(bytes[i - 1], b'e' | b'E')
                    && (i == 1 || !is_ident_char(bytes[i - 2]));
                i = scan_single_quoted(bytes, i + 1, escape_string);
            }
            b'"' => {
                i = scan_double_quoted(bytes, i + 1);
            }
            b'-' if i + 1 < len && bytes[i + 1] == b'-' => {
                i += 2;
                while i < len && bytes[i] != b'\n' {
                    i += 1;
                }
            }
            b'/' if i + 1 < len && bytes[i + 1] == b'*' => {
                i = scan_block_comment(bytes, i + 2);
            }
            b'$' => {
                if let Some((tag_end, tag)) = parse_dollar_tag(bytes, i) {
                    i = scan_dollar_quoted(bytes, tag_end, tag);
                } else {
                    i += 1;
                }
            }
            _ => {
                i += 1;
            }
        }
    }

    let trailing = sql[start..].trim();
    if has_executable_sql(trailing) {
        statements.push(trailing);
    }
    statements
}

/// Execute one or more parameterless SQL statements sequentially against `db`, returning the
/// final statement's [`QueryResult`].
///
/// - When an ambient transaction (`with_ambient_transaction`) is active, statements join it.
/// - When standalone, statements wrapped in a single outer `BEGIN ... COMMIT` or `BEGIN ... ROLLBACK`
///   execute through `db.begin()`, while unclosed or mid-script manual transaction commands are
///   rejected so the single PGlite connection is never left inside an open transaction.
/// - Otherwise all statements run in order on one checked-out connection.
pub async fn exec_sql(db: &dyn Database, sql: &str) -> Result<QueryResult, DatabaseError> {
    let statements = split_sql_statements(sql);
    if statements.is_empty() {
        return Ok(QueryResult::default());
    }

    if has_active_transaction() {
        for stmt in &statements {
            if is_manual_tx_control(stmt) {
                return Err(DatabaseError::new(ErrorKind::InvalidParameters, None, None));
            }
        }
        let mut last = QueryResult::default();
        for stmt in statements {
            last = query_in_context(db, stmt, &[]).await?;
        }
        return Ok(last);
    }

    // Handle a clean outer `BEGIN; ...; COMMIT;` or `BEGIN; ...; ROLLBACK;` wrapper.
    if statements.len() >= 2
        && is_begin_statement(statements[0])
        && (is_commit_statement(statements[statements.len() - 1])
            || is_rollback_statement(statements[statements.len() - 1]))
    {
        let commit = is_commit_statement(statements[statements.len() - 1]);
        let inner = &statements[1..statements.len() - 1];
        if inner.iter().any(|stmt| is_manual_tx_control(stmt)) {
            return Err(DatabaseError::new(ErrorKind::InvalidParameters, None, None));
        }
        let mut tx = db.begin().await?;
        let mut last = QueryResult::default();
        for stmt in inner {
            match tx.query(stmt, &[]).await {
                Ok(result) => last = result,
                Err(error) => {
                    let _ = tx.rollback().await;
                    return Err(error);
                }
            }
        }
        if commit {
            tx.commit().await?;
            return Ok(last);
        }
        tx.rollback().await?;
        return Ok(QueryResult::default());
    }

    if statements.iter().any(|stmt| is_manual_tx_control(stmt)) {
        return Err(DatabaseError::new(ErrorKind::InvalidParameters, None, None));
    }

    let mut conn = db.connect().await?;
    let mut last = QueryResult::default();
    for stmt in statements {
        last = conn.query(stmt, &[]).await?;
    }
    Ok(last)
}

fn is_ident_char(byte: u8) -> bool {
    byte.is_ascii_alphanumeric() || byte == b'_' || byte == b'$'
}

fn scan_single_quoted(bytes: &[u8], mut i: usize, escape_string: bool) -> usize {
    let len = bytes.len();
    while i < len {
        if escape_string && bytes[i] == b'\\' && i + 1 < len {
            i += 2;
            continue;
        }
        if bytes[i] == b'\'' {
            if i + 1 < len && bytes[i + 1] == b'\'' {
                i += 2;
                continue;
            }
            return i + 1;
        }
        i += 1;
    }
    len
}

fn scan_double_quoted(bytes: &[u8], mut i: usize) -> usize {
    let len = bytes.len();
    while i < len {
        if bytes[i] == b'"' {
            if i + 1 < len && bytes[i + 1] == b'"' {
                i += 2;
                continue;
            }
            return i + 1;
        }
        i += 1;
    }
    len
}

fn scan_block_comment(bytes: &[u8], mut i: usize) -> usize {
    let len = bytes.len();
    let mut depth = 1usize;
    while i < len && depth > 0 {
        if i + 1 < len && bytes[i] == b'/' && bytes[i + 1] == b'*' {
            depth += 1;
            i += 2;
        } else if i + 1 < len && bytes[i] == b'*' && bytes[i + 1] == b'/' {
            depth -= 1;
            i += 2;
        } else {
            i += 1;
        }
    }
    i
}

fn parse_dollar_tag(bytes: &[u8], start: usize) -> Option<(usize, &[u8])> {
    let len = bytes.len();
    let mut j = start + 1;
    if j < len && bytes[j] == b'$' {
        return Some((j + 1, &bytes[start..=j]));
    }
    if j >= len || !(bytes[j].is_ascii_alphabetic() || bytes[j] == b'_') {
        return None;
    }
    j += 1;
    while j < len && (bytes[j].is_ascii_alphanumeric() || bytes[j] == b'_') {
        j += 1;
    }
    if j < len && bytes[j] == b'$' {
        Some((j + 1, &bytes[start..=j]))
    } else {
        None
    }
}

fn scan_dollar_quoted(bytes: &[u8], mut i: usize, tag: &[u8]) -> usize {
    let len = bytes.len();
    while i + tag.len() <= len {
        if &bytes[i..i + tag.len()] == tag {
            return i + tag.len();
        }
        i += 1;
    }
    len
}

fn strip_leading_trivia(sql: &str) -> &str {
    let bytes = sql.as_bytes();
    let len = bytes.len();
    let mut i = 0;
    while i < len {
        if bytes[i].is_ascii_whitespace() {
            i += 1;
        } else if i + 1 < len && bytes[i] == b'-' && bytes[i + 1] == b'-' {
            i += 2;
            while i < len && bytes[i] != b'\n' {
                i += 1;
            }
        } else if i + 1 < len && bytes[i] == b'/' && bytes[i + 1] == b'*' {
            i = scan_block_comment(bytes, i + 2);
        } else {
            break;
        }
    }
    &sql[i..]
}

fn has_executable_sql(segment: &str) -> bool {
    !strip_leading_trivia(segment).is_empty()
}

fn leading_keywords(statement: &str) -> (Option<&str>, Option<&str>) {
    let body = strip_leading_trivia(statement);
    let mut words = body.split_whitespace();
    (words.next(), words.next())
}

fn is_begin_statement(statement: &str) -> bool {
    match leading_keywords(statement) {
        (Some(first), _) if first.eq_ignore_ascii_case("BEGIN") => true,
        (Some(first), Some(second))
            if first.eq_ignore_ascii_case("START")
                && second.eq_ignore_ascii_case("TRANSACTION") =>
        {
            true
        }
        _ => false,
    }
}

fn is_commit_statement(statement: &str) -> bool {
    matches!(
        leading_keywords(statement),
        (Some(first), _) if first.eq_ignore_ascii_case("COMMIT") || first.eq_ignore_ascii_case("END")
    )
}

fn is_rollback_statement(statement: &str) -> bool {
    matches!(
        leading_keywords(statement),
        (Some(first), _) if first.eq_ignore_ascii_case("ROLLBACK") || first.eq_ignore_ascii_case("ABORT")
    )
}

fn is_manual_tx_control(statement: &str) -> bool {
    is_begin_statement(statement)
        || is_commit_statement(statement)
        || is_rollback_statement(statement)
}
