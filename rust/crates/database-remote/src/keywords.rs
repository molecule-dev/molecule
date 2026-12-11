//! SQL read-only vs mutating query classification matching `@molecule/api-database-remote`.

const READ_VERBS: &[&str] = &[
    "SELECT", "WITH", "EXPLAIN", "SHOW", "DESCRIBE", "DESC", "PRAGMA", "VALUES", "TABLE",
];

const MUTATING_VERBS: &[&str] = &[
    "INSERT", "UPDATE", "DELETE", "DROP", "ALTER", "CREATE", "TRUNCATE", "REPLACE", "MERGE",
    "GRANT", "REVOKE", "VACUUM", "REINDEX", "CLUSTER", "CALL", "DO", "EXEC", "EXECUTE", "COMMENT",
    "NOTIFY", "LOCK", "UNLOCK", "ATTACH", "DETACH", "RENAME", "LOAD", "IMPORT", "COPY", "SET",
    "RESET",
];

/// Return `true` if `sql` is a mutating or non-read-only SQL statement.
///
/// Mirrors TypeScript `isMutating` from `@molecule/api-database-remote/keywords.ts`:
/// strips leading whitespace and `--` / `/* ... */` comments, checks the leading verb
/// against the read-only allowlist and mutating verb list, inspects `WITH` CTEs for
/// data-modifying statements, and catches `SELECT ... INTO` and `PRAGMA name = value`.
pub fn is_mutating(sql: &str) -> bool {
    let trimmed = strip_leading_comments(sql);
    let Some((first_word, rest)) = next_word(trimmed) else {
        return false;
    };
    let verb = first_word.to_ascii_uppercase();
    if MUTATING_VERBS.contains(&verb.as_str()) {
        return true;
    }
    if !READ_VERBS.contains(&verb.as_str()) {
        return true;
    }
    match verb.as_str() {
        "WITH" => has_mutating_keyword_outside_literals(rest),
        "EXPLAIN" => {
            let after_explain = strip_leading_comments(rest);
            let upper = after_explain.to_ascii_uppercase();
            if upper.starts_with("ANALYZE") {
                return true;
            }
            if let Some((second, tail)) = next_word(after_explain) {
                let s = second.to_ascii_uppercase();
                if MUTATING_VERBS.contains(&s.as_str()) {
                    return true;
                }
                if s == "WITH" {
                    return has_mutating_keyword_outside_literals(tail);
                }
            }
            false
        }
        "PRAGMA" => has_assignment_outside_literals(rest),
        "SELECT" => has_select_into_outside_literals(rest),
        _ => false,
    }
}

fn strip_leading_comments(mut input: &str) -> &str {
    loop {
        input = input.trim_start();
        if let Some(rest) = input.strip_prefix("--") {
            input = match rest.find('\n') {
                Some(idx) => &rest[idx + 1..],
                None => "",
            };
        } else if let Some(rest) = input.strip_prefix("/*") {
            // Support nested block comments (PostgreSQL) and fail closed on unclosed comments.
            let bytes = rest.as_bytes();
            let mut depth = 1usize;
            let mut i = 0usize;
            while i < bytes.len() && depth > 0 {
                if i + 1 < bytes.len() && bytes[i] == b'/' && bytes[i + 1] == b'*' {
                    depth += 1;
                    i += 2;
                } else if i + 1 < bytes.len() && bytes[i] == b'*' && bytes[i + 1] == b'/' {
                    depth -= 1;
                    i += 2;
                } else {
                    i += 1;
                }
            }
            input = &rest[i..];
        } else {
            return input;
        }
    }
}

fn next_word(input: &str) -> Option<(&str, &str)> {
    let trimmed = input.trim_start();
    let end = trimmed
        .bytes()
        .take_while(|byte| byte.is_ascii_alphanumeric() || *byte == b'_')
        .count();
    if end == 0 {
        return None;
    }
    Some((&trimmed[..end], &trimmed[end..]))
}

fn tokenize_keywords(sql: &str) -> Vec<String> {
    let bytes = sql.as_bytes();
    let mut words = Vec::new();
    let mut i = 0;
    while i < bytes.len() {
        match bytes[i] {
            b'\'' | b'"' | b'`' => {
                let quote = bytes[i];
                i += 1;
                while i < bytes.len() {
                    if bytes[i] == quote {
                        i += 1;
                        if i < bytes.len() && bytes[i] == quote {
                            i += 1;
                            continue;
                        }
                        break;
                    }
                    if quote == b'\'' && bytes[i] == b'\\' && i + 1 < bytes.len() {
                        i += 2;
                        continue;
                    }
                    i += 1;
                }
            }
            b'-' if i + 1 < bytes.len() && bytes[i + 1] == b'-' => {
                i += 2;
                while i < bytes.len() && bytes[i] != b'\n' {
                    i += 1;
                }
            }
            b'/' if i + 1 < bytes.len() && bytes[i + 1] == b'*' => {
                i += 2;
                let mut depth = 1usize;
                while i < bytes.len() && depth > 0 {
                    if i + 1 < bytes.len() && bytes[i] == b'/' && bytes[i + 1] == b'*' {
                        depth += 1;
                        i += 2;
                    } else if i + 1 < bytes.len() && bytes[i] == b'*' && bytes[i + 1] == b'/' {
                        depth -= 1;
                        i += 2;
                    } else {
                        i += 1;
                    }
                }
            }
            b if b.is_ascii_alphabetic() || b == b'_' => {
                let start = i;
                while i < bytes.len() && (bytes[i].is_ascii_alphanumeric() || bytes[i] == b'_') {
                    i += 1;
                }
                words.push(sql[start..i].to_ascii_uppercase());
            }
            _ => i += 1,
        }
    }
    words
}

fn has_mutating_keyword_outside_literals(sql: &str) -> bool {
    tokenize_keywords(sql)
        .iter()
        .any(|word| MUTATING_VERBS.contains(&word.as_str()))
}

fn has_select_into_outside_literals(sql: &str) -> bool {
    tokenize_keywords(sql).iter().any(|word| word == "INTO")
}

fn has_assignment_outside_literals(sql: &str) -> bool {
    let bytes = sql.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        match bytes[i] {
            b'\'' | b'"' => {
                let quote = bytes[i];
                i += 1;
                while i < bytes.len() {
                    if bytes[i] == quote {
                        i += 1;
                        if i < bytes.len() && bytes[i] == quote {
                            i += 1;
                            continue;
                        }
                        break;
                    }
                    i += 1;
                }
            }
            b'=' => return true,
            _ => i += 1,
        }
    }
    false
}
