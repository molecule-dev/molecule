use std::{collections::HashMap, ops::Range, sync::LazyLock};

use regex_lite::Regex;

use super::preflight::{MysqlMigrationIssue, migration_issues};
use crate::migrations::{Dialect, mask, mask_tokens, skip_quote};

/// Safe utf8mb4 index prefix length (191 * 4 = 764 bytes; up to 4 columns fit under MySQL's 3072-byte limit).
const IDX_PREFIX: usize = 191;

const IDENTIFIER: &str = r#"(?:"(?:""|[^"])*"|`(?:``|[^`])*`|[A-Za-z_][A-Za-z0-9_$]*)"#;

static CREATE_TABLE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(&format!(
        r"(?is)^\s*CREATE\s+(?:TEMPORARY\s+)?TABLE\s+(?:(?<condition>IF\s+NOT\s+EXISTS\s+))?(?<table>{IDENTIFIER})\s*\("
    )).expect("fixed MySQL table pattern")
});
static COLUMN: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(&format!(
        r"(?i)^\s*(?<column>{IDENTIFIER})\s+(?<type>[A-Z][A-Z0-9_]*)"
    ))
    .expect("fixed MySQL column pattern")
});
static VARCHAR_LENGTH: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^\s*\(\s*(?<len>\d+)\s*\)").expect("fixed varchar length pattern")
});
static CHAR_VARYING_LENGTH: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)^\s+VARYING\s*\(\s*(?<len>\d+)\s*\)")
        .expect("fixed character varying length pattern")
});
static INLINE_UNIQUE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)\s+UNIQUE\b").expect("fixed inline unique pattern"));
static TABLE_UNIQUE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(&format!(
        r"(?is)^\s*(?:CONSTRAINT\s+{IDENTIFIER}\s+)?UNIQUE\s*\("
    ))
    .expect("fixed table unique pattern")
});
static LEADING_IDENT: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(&format!(r"^\s*(?<ident>{IDENTIFIER})")).expect("fixed leading identifier pattern")
});
static INLINE_REFERENCE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(&format!(
        r"(?is)\s+(?:(?<name>CONSTRAINT\s+{IDENTIFIER})\s+)?(?<reference>REFERENCES\s+{IDENTIFIER}\s*\(\s*{IDENTIFIER}\s*\)(?:\s+ON\s+(?:DELETE|UPDATE)\s+(?:CASCADE|RESTRICT|NO\s+ACTION|SET\s+NULL)){{0,2}})"
    )).expect("fixed MySQL inline foreign key pattern")
});
static CREATE_INDEX: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(&format!(
        r"(?is)^\s*CREATE\s+(?:UNIQUE\s+)?INDEX\s+(?:(?<condition>IF\s+NOT\s+EXISTS\s+))?{IDENTIFIER}\s+ON\s+(?<table>{IDENTIFIER})(?<method>\s+USING\s+(?:BTREE|GIN|GIST|HASH)\b)?\s*\("
    )).expect("fixed MySQL index pattern")
});
static WHERE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)^\s*WHERE\b").expect("fixed index predicate pattern"));
static ADD_COLUMN: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(&format!(
        r"(?is)^\s*ALTER\s+TABLE\s+(?<table>{IDENTIFIER})\s+ADD\s+COLUMN\s+(?:(?<condition>IF\s+NOT\s+EXISTS\s+))?"
    )).expect("fixed MySQL add column pattern")
});
static UUID_DEFAULT: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)\bDEFAULT\s+(?<function>gen_random_uuid\s*\(\s*\))")
        .expect("fixed UUID default pattern")
});
static DEFAULT: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)\bDEFAULT\b").expect("fixed default pattern"));
static DEFAULT_CAST: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)^\s*::\s*(?:JSONB?|TEXT)\b").expect("fixed default cast pattern")
});

#[derive(Clone, Copy, Debug, Default)]
struct ColumnTypeMeta {
    needs_prefix: bool,
    is_json: bool,
}

type TableTypes = HashMap<String, HashMap<String, ColumnTypeMeta>>;

#[derive(Clone, Copy)]
pub(super) enum ConditionalDdl {
    Index,
    Column,
    Table,
}

pub(super) struct Statement {
    pub sql: String,
    pub conditional: Option<ConditionalDdl>,
}

static PG_CAST: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r"(?i)::\s*(?:[A-Z_][A-Z0-9_]*\.)?[A-Z_][A-Z0-9_]*(?:\s+(?:VARYING|PRECISION|WITH\s+TIME\s+ZONE|WITHOUT\s+TIME\s+ZONE))?(?:\s*\([^)]*\))?(?:\s*\[\s*\])*",
    )
    .expect("fixed PostgreSQL cast pattern")
});
static CURRENT_TEMPORAL_DEFAULT: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)\bDEFAULT\s+(?<expr>CURRENT_DATE|CURRENT_TIME)\b")
        .expect("fixed temporal default pattern")
});

/// Translate PostgreSQL-dialect DDL statements into MySQL 8-compatible statements.
pub fn translate_ddl_to_mysql(sql: &str) -> Vec<String> {
    translate(sql)
        .into_iter()
        .map(|statement| statement.sql)
        .collect()
}

/// Refuse unsupported PostgreSQL DDL constructs (such as UNIQUE partial indexes or
/// `ON DELETE/UPDATE SET DEFAULT`) before translating into MySQL 8-compatible statements.
pub fn translate_ddl_to_mysql_checked(
    sql: &str,
    source: Option<&str>,
) -> Result<Vec<String>, Vec<MysqlMigrationIssue>> {
    let issues = migration_issues(source.unwrap_or("<inline>"), sql);
    if !issues.is_empty() {
        return Err(issues);
    }
    Ok(translate_ddl_to_mysql(sql))
}

pub(super) fn translate(sql: &str) -> Vec<Statement> {
    let code = mask(sql, Dialect::Postgres);
    let mut offset = 0;
    let mut table_types: TableTypes = HashMap::new();
    code.split_inclusive(';')
        .filter_map(|masked| {
            let start = offset;
            offset += masked.len();
            let statement = &sql[start..offset];
            if masked.trim().trim_end_matches(';').trim().is_empty() {
                return None;
            }
            translate_statement(statement, masked, &mut table_types)
        })
        .collect()
}

fn translate_statement(
    statement: &str,
    masked: &str,
    table_types: &mut TableTypes,
) -> Option<Statement> {
    let tokens = mask_tokens(statement, Dialect::Postgres, true);
    let mut conditional = None;
    let sql = if let Some(table) = CREATE_TABLE.captures(&tokens) {
        let head = table.get(0).expect("complete table match");
        let table_key = normalize_ident(table.name("table").expect("table name").as_str());
        conditional = table.name("condition").map(|_| ConditionalDdl::Table);
        let columns = table_types.entry(table_key).or_default();
        strip_pg_casts(&translate_table(statement, masked, head.end(), columns))
    } else if let Some(index) = CREATE_INDEX.captures(&tokens) {
        let columns = index.get(0).expect("complete index match");
        let table_key = normalize_ident(index.name("table").expect("index table name").as_str());
        let mut result = statement.to_owned();
        if let Some(end) = closing_paren(masked, columns.end()) {
            // Functional / expression indexes contain function calls or parenthesized expressions;
            // MySQL rejects PostgreSQL expression indexes without matching syntax, so omit them,
            // while still preserving valid column prefix lengths like `"email"(64)`.
            if has_expression_index_column(
                &statement[columns.end()..end],
                &masked[columns.end()..end],
            ) {
                return None;
            }
            let rewritten_cols = if let Some(types) = table_types.get(&table_key) {
                let (rewritten, references_json) = prefix_column_list(
                    &statement[columns.end()..end],
                    &masked[columns.end()..end],
                    types,
                );
                if references_json {
                    return None;
                }
                (rewritten != statement[columns.end()..end]).then_some(rewritten)
            } else {
                None
            };
            // Preflight has already refused a unique partial index.
            if WHERE.is_match(&masked[end + 1..]) {
                result.truncate(end + 1);
            }
            if let Some(rewritten) = rewritten_cols {
                result.replace_range(columns.end()..end, &rewritten);
            }
        }
        if let Some(method) = index.name("method") {
            result.replace_range(method.range(), "");
        }
        if let Some(condition) = index.name("condition") {
            result.replace_range(condition.range(), "");
            conditional = Some(ConditionalDdl::Index);
        }
        strip_pg_casts(&result)
    } else if let Some(add) = ADD_COLUMN.captures(&tokens) {
        let head = add.get(0).expect("complete ADD COLUMN match");
        let table_key = normalize_ident(add.name("table").expect("alter table name").as_str());
        // MySQL aborts the whole ALTER if any column is a duplicate.
        // A guarded single-column operation is the only safe duplicate to skip.
        if top_level_commas(&masked[head.end()..]).next().is_some() {
            return Some(Statement {
                sql: strip_pg_casts(statement),
                conditional: None,
            });
        }
        let mut result = statement[..head.end()].to_owned();
        if let Some(condition) = add.name("condition") {
            result.replace_range(condition.range(), "");
            conditional = Some(ConditionalDdl::Column);
        }
        let (column, constraints, meta) = translate_column(&statement[head.end()..]);
        if let Some((col_key, col_meta)) = meta {
            table_types
                .entry(table_key)
                .or_default()
                .insert(col_key, col_meta);
        }
        if constraints.is_empty() {
            result.push_str(&column);
        } else {
            let trimmed = column.trim_end();
            let had_semicolon = trimmed.ends_with(';');
            result.push_str(trimmed.trim_end_matches(';'));
            for constraint in constraints {
                result.push_str(", ADD ");
                result.push_str(&constraint);
            }
            if had_semicolon {
                result.push(';');
            }
        }
        strip_pg_casts(&result)
    } else {
        strip_pg_casts(statement)
    };
    Some(Statement { sql, conditional })
}

fn strip_pg_casts(sql: &str) -> String {
    let code = mask(sql, Dialect::Postgres);
    let mut output = String::with_capacity(sql.len());
    let mut cursor = 0;
    for found in PG_CAST.find_iter(&code) {
        output.push_str(&sql[cursor..found.start()]);
        cursor = found.end();
    }
    output.push_str(&sql[cursor..]);
    output
}

fn closing_paren(masked: &str, start: usize) -> Option<usize> {
    let mut depth = 0;
    masked
        .bytes()
        .enumerate()
        .skip(start)
        .find_map(|(index, byte)| {
            match byte {
                b'(' => depth += 1,
                b')' if depth == 0 => return Some(index),
                b')' => depth -= 1,
                _ => {}
            }
            None
        })
}

fn translate_table(
    statement: &str,
    masked: &str,
    start: usize,
    types: &mut HashMap<String, ColumnTypeMeta>,
) -> String {
    let Some(end) = closing_paren(masked, start) else {
        return statement.to_owned();
    };
    let mut spans = Vec::new();
    let mut column_start = start;
    for index in top_level_commas(&masked[start..end])
        .map(|index| start + index)
        .chain([end])
    {
        spans.push((column_start, index));
        column_start = index + 1;
    }

    // Pass 1: collect every column's type metadata before translating constraints.
    for &(item_start, item_end) in &spans {
        if let Some((col_key, meta)) = inspect_column_type(&statement[item_start..item_end]) {
            types.insert(col_key, meta);
        }
    }

    // Pass 2: translate columns, hoist inline FK/long-UNIQUE constraints, and prefix table UNIQUE lists.
    let mut output = statement[..start].to_owned();
    let mut constraints = Vec::new();
    for (item_start, item_end) in spans {
        let item = &statement[item_start..item_end];
        let (translated, extra, meta) = translate_column(item);
        if meta.is_some() {
            constraints.extend(extra);
            output.push_str(&translated);
        } else {
            output.push_str(&translate_table_constraint(
                item,
                &masked[item_start..item_end],
                types,
            ));
        }
        if item_end != end {
            output.push(',');
        }
    }
    for constraint in constraints {
        output.push_str(",\n  ");
        output.push_str(&constraint);
    }
    output.push_str(&statement[end..]);
    output
}

fn translate_table_constraint(
    source: &str,
    masked: &str,
    types: &HashMap<String, ColumnTypeMeta>,
) -> String {
    let tokens = mask_tokens(source, Dialect::Postgres, true);
    let Some(found) = TABLE_UNIQUE.find(&tokens) else {
        return source.to_owned();
    };
    let Some(end) = closing_paren(masked, found.end()) else {
        return source.to_owned();
    };
    let (rewritten, _) =
        prefix_column_list(&source[found.end()..end], &masked[found.end()..end], types);
    let mut result = source.to_owned();
    result.replace_range(found.end()..end, &rewritten);
    result
}

fn has_expression_index_column(source: &str, masked: &str) -> bool {
    let mut seg_start = 0;
    for seg_end in top_level_commas(masked).chain([source.len()]) {
        let masked_seg = &masked[seg_start..seg_end];
        if masked_seg.contains('(') {
            let segment = &source[seg_start..seg_end];
            let Some(caps) = LEADING_IDENT.captures(segment) else {
                return true;
            };
            let ident = caps.name("ident").expect("leading identifier");
            let after = &segment[ident.end()..];
            let Some(prefix) = VARCHAR_LENGTH.find(after) else {
                return true;
            };
            if after[prefix.end()..].contains('(') {
                return true;
            }
        }
        seg_start = seg_end + 1;
    }
    false
}

fn prefix_column_list(
    source: &str,
    masked: &str,
    types: &HashMap<String, ColumnTypeMeta>,
) -> (String, bool) {
    let mut output = String::with_capacity(source.len() + 16);
    let mut seg_start = 0;
    for seg_end in top_level_commas(masked).chain([source.len()]) {
        let segment = &source[seg_start..seg_end];
        if let Some(caps) = LEADING_IDENT.captures(segment) {
            let ident = caps.name("ident").expect("leading identifier");
            if let Some(meta) = types.get(&normalize_ident(ident.as_str())) {
                if meta.is_json {
                    return (String::new(), true);
                }
                let after = &segment[ident.end()..];
                if meta.needs_prefix && !after.trim_start().starts_with('(') {
                    output.push_str(&segment[..ident.end()]);
                    output.push_str(&format!("({IDX_PREFIX})"));
                    output.push_str(after);
                } else {
                    output.push_str(segment);
                }
            } else {
                output.push_str(segment);
            }
        } else {
            output.push_str(segment);
        }
        if seg_end != source.len() {
            output.push(',');
        }
        seg_start = seg_end + 1;
    }
    (output, false)
}

fn top_level_commas(masked: &str) -> impl Iterator<Item = usize> + '_ {
    let mut depth = 0;
    masked.bytes().enumerate().filter_map(move |(index, byte)| {
        match byte {
            b'(' => depth += 1,
            b')' => depth -= 1,
            b',' if depth == 0 => return Some(index),
            _ => {}
        }
        None
    })
}

fn is_constraint_keyword(name: &str) -> bool {
    [
        "PRIMARY",
        "UNIQUE",
        "CONSTRAINT",
        "FOREIGN",
        "CHECK",
        "KEY",
        "INDEX",
    ]
    .iter()
    .any(|keyword| name.eq_ignore_ascii_case(keyword))
}

fn normalize_ident(raw: &str) -> String {
    let trimmed = raw.trim();
    let unquoted = if let Some(inner) = trimmed.strip_prefix('"').and_then(|s| s.strip_suffix('"'))
    {
        inner.replace("\"\"", "\"")
    } else if let Some(inner) = trimmed.strip_prefix('`').and_then(|s| s.strip_suffix('`')) {
        inner.replace("``", "`")
    } else {
        trimmed.to_owned()
    };
    unquoted.to_ascii_lowercase()
}

fn classify_column_type(data_type: &str, remainder_tokens: &str) -> ColumnTypeMeta {
    let upper = data_type.to_ascii_uppercase();
    let is_json = matches!(upper.as_str(), "JSON" | "JSONB");
    let needs_prefix = match upper.as_str() {
        "TINYTEXT" | "TEXT" | "MEDIUMTEXT" | "LONGTEXT" | "BLOB" | "TINYBLOB" | "MEDIUMBLOB"
        | "LONGBLOB" => true,
        "VARCHAR" | "VARBINARY" => VARCHAR_LENGTH
            .captures(remainder_tokens)
            .and_then(|caps| caps.name("len")?.as_str().parse::<usize>().ok())
            .is_some_and(|len| len > IDX_PREFIX),
        "CHARACTER" => CHAR_VARYING_LENGTH
            .captures(remainder_tokens)
            .and_then(|caps| caps.name("len")?.as_str().parse::<usize>().ok())
            .is_some_and(|len| len > IDX_PREFIX),
        _ => false,
    };
    ColumnTypeMeta {
        needs_prefix,
        is_json,
    }
}

fn inspect_column_type(source: &str) -> Option<(String, ColumnTypeMeta)> {
    let tokens = mask_tokens(source, Dialect::Postgres, true);
    let column = COLUMN.captures(&tokens)?;
    let name = column.name("column")?;
    if is_constraint_keyword(name.as_str()) {
        return None;
    }
    let data_type = column.name("type")?;
    let meta = classify_column_type(data_type.as_str(), &tokens[data_type.end()..]);
    Some((normalize_ident(&source[name.range()]), meta))
}

fn is_top_level_offset(tokens: &str, offset: usize) -> bool {
    let mut depth = 0usize;
    for &byte in &tokens.as_bytes()[..offset.min(tokens.len())] {
        match byte {
            b'(' => depth += 1,
            b')' => depth = depth.saturating_sub(1),
            _ => {}
        }
    }
    depth == 0
}

fn translate_column(source: &str) -> (String, Vec<String>, Option<(String, ColumnTypeMeta)>) {
    let tokens = mask_tokens(source, Dialect::Postgres, true);
    let Some(column) = COLUMN.captures(&tokens) else {
        return (source.to_owned(), Vec::new(), None);
    };
    let name = column.name("column").expect("required column name");
    if is_constraint_keyword(name.as_str()) {
        return (source.to_owned(), Vec::new(), None);
    }
    let data_type = column.name("type").expect("required column type");
    let tail = &tokens[data_type.end()..];
    let meta = classify_column_type(data_type.as_str(), tail);
    let col_raw = &source[name.range()];
    let mut constraints = Vec::new();
    let mut edits: Vec<(Range<usize>, &'static str)> = Vec::new();

    if let Some(replacement) = match data_type.as_str().to_ascii_uppercase().as_str() {
        "UUID" => Some("CHAR(36)"),
        "TIMESTAMPTZ" => Some("TIMESTAMP"),
        "JSONB" => Some("JSON"),
        _ => None,
    } {
        edits.push((data_type.range(), replacement));
    }

    let mut reference_range: Option<Range<usize>> = None;
    if let Some(reference) = INLINE_REFERENCE.captures(tail) {
        let local_range = reference.get(0).expect("complete reference match").range();
        let abs_range = (data_type.end() + local_range.start)..(data_type.end() + local_range.end);
        let definition = reference
            .name("reference")
            .expect("required reference clause");
        let def_start = data_type.end() + definition.range().start;
        let def_end = data_type.end() + definition.range().end;
        let prefix = reference.name("name").map_or("", |constraint| {
            let c_start = data_type.end() + constraint.range().start;
            &source[c_start..def_start]
        });
        constraints.push(format!(
            "{prefix}FOREIGN KEY ({col_raw}) {}",
            &source[def_start..def_end]
        ));
        reference_range = Some(abs_range.clone());
        edits.push((abs_range, ""));
    }

    if meta.needs_prefix {
        for found in INLINE_UNIQUE.find_iter(tail) {
            if !is_top_level_offset(tail, found.start()) {
                continue;
            }
            let abs_range = (data_type.end() + found.start())..(data_type.end() + found.end());
            if reference_range
                .as_ref()
                .is_some_and(|r| abs_range.start < r.end && r.start < abs_range.end)
            {
                continue;
            }
            constraints.push(format!("UNIQUE ({col_raw}({IDX_PREFIX}))"));
            edits.push((abs_range, ""));
            break;
        }
    }

    edits.sort_by_key(|edit| std::cmp::Reverse(edit.0.start));
    let mut translated = source.to_owned();
    for (range, replacement) in edits {
        translated.replace_range(range, replacement);
    }

    let code = mask(&translated, Dialect::Postgres);
    let uuid_default: Option<Range<usize>> = UUID_DEFAULT
        .captures(&code)
        .and_then(|value| value.name("function"))
        .map(|function| function.range());
    if let Some(function) = uuid_default {
        translated.replace_range(function, "(UUID())");
    } else if let Some(temporal) = CURRENT_TEMPORAL_DEFAULT
        .captures(&code)
        .and_then(|caps| caps.name("expr"))
    {
        let range = temporal.range();
        let expr = translated[range.clone()].to_owned();
        translated.replace_range(range, &format!("({expr})"));
    } else if [
        "JSONB",
        "JSON",
        "TINYTEXT",
        "TEXT",
        "MEDIUMTEXT",
        "LONGTEXT",
        "TINYBLOB",
        "BLOB",
        "MEDIUMBLOB",
        "LONGBLOB",
    ]
    .iter()
    .any(|kind| data_type.as_str().eq_ignore_ascii_case(kind))
    {
        if let Some(default) = DEFAULT.find(&code) {
            let suffix = &translated[default.end()..];
            let start = default.end() + suffix.len() - suffix.trim_start().len();
            if translated.as_bytes().get(start) == Some(&b'\'') {
                let end = skip_quote(translated.as_bytes(), start + 1, b'\'', false);
                let cast_end = DEFAULT_CAST
                    .find(&code[end..])
                    .map_or(end, |cast| end + cast.end());
                translated.replace_range(end..cast_end, ")");
                translated.insert(start, '(');
            }
        }
    }
    (
        translated,
        constraints,
        Some((normalize_ident(col_raw), meta)),
    )
}
