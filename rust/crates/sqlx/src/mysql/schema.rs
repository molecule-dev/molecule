use std::{ops::Range, sync::LazyLock};

use regex_lite::Regex;

use crate::migrations::{Dialect, mask, mask_tokens, skip_quote};

const IDENTIFIER: &str = r#"(?:"(?:""|[^"])*"|[A-Za-z_][A-Za-z0-9_$]*)"#;

static CREATE_TABLE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(&format!(
        r"(?is)^\s*CREATE\s+(?:TEMPORARY\s+)?TABLE\s+(?:(?<condition>IF\s+NOT\s+EXISTS\s+))?{IDENTIFIER}\s*\("
    )).expect("fixed MySQL table pattern")
});
static COLUMN: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(&format!(
        r"(?i)^\s*(?<column>{IDENTIFIER})\s+(?<type>[A-Z][A-Z0-9_]*)"
    ))
    .expect("fixed MySQL column pattern")
});
static INLINE_REFERENCE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(&format!(
        r"(?is)\s+(?:(?<name>CONSTRAINT\s+{IDENTIFIER})\s+)?(?<reference>REFERENCES\s+{IDENTIFIER}\s*\(\s*{IDENTIFIER}\s*\)(?:\s+ON\s+(?:DELETE|UPDATE)\s+(?:CASCADE|RESTRICT|NO\s+ACTION|SET\s+NULL)){{0,2}})"
    )).expect("fixed MySQL inline foreign key pattern")
});
static CREATE_INDEX: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(&format!(
        r"(?is)^\s*CREATE\s+(?:UNIQUE\s+)?INDEX\s+(?:(?<condition>IF\s+NOT\s+EXISTS\s+))?{IDENTIFIER}\s+ON\s+{IDENTIFIER}(?<method>\s+USING\s+(?:BTREE|GIN|GIST|HASH)\b)?\s*\("
    )).expect("fixed MySQL index pattern")
});
static WHERE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)^\s*WHERE\b").expect("fixed index predicate pattern"));
static ADD_COLUMN: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(&format!(
        r"(?is)^\s*ALTER\s+TABLE\s+{IDENTIFIER}\s+ADD\s+COLUMN\s+(?:(?<condition>IF\s+NOT\s+EXISTS\s+))?"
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

pub(super) fn translate(sql: &str) -> Vec<Statement> {
    let code = mask(sql, Dialect::Postgres);
    let mut offset = 0;
    code.split_inclusive(';')
        .filter_map(|masked| {
            let start = offset;
            offset += masked.len();
            let statement = &sql[start..offset];
            if masked.trim().trim_end_matches(';').trim().is_empty() {
                return None;
            }
            translate_statement(statement, masked)
        })
        .collect()
}

fn translate_statement(statement: &str, masked: &str) -> Option<Statement> {
    let tokens = mask_tokens(statement, Dialect::Postgres, true);
    let mut conditional = None;
    let sql = if let Some(table) = CREATE_TABLE.captures(&tokens) {
        let head = table.get(0).expect("complete table match");
        conditional = table.name("condition").map(|_| ConditionalDdl::Table);
        strip_pg_casts(&translate_table(statement, masked, head.end()))
    } else if let Some(index) = CREATE_INDEX.captures(&tokens) {
        let columns = index.get(0).expect("complete index match");
        let mut result = statement.to_owned();
        if let Some(end) = closing_paren(masked, columns.end()) {
            // Functional / expression indexes contain nested '(' inside the index column list;
            // MySQL rejects PostgreSQL expression indexes without matching syntax, so omit them.
            if masked[columns.end()..end].contains('(') {
                return None;
            }
            // Preflight has already refused a unique partial index.
            if WHERE.is_match(&masked[end + 1..]) {
                result.truncate(end + 1);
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
        let (column, reference) = translate_column(&statement[head.end()..]);
        if let Some(reference) = reference {
            result.push_str(column.trim_end().trim_end_matches(';'));
            result.push_str(", ADD ");
            result.push_str(&reference);
        } else {
            result.push_str(&column);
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

fn translate_table(statement: &str, masked: &str, start: usize) -> String {
    let Some(end) = closing_paren(masked, start) else {
        return statement.to_owned();
    };
    let mut output = statement[..start].to_owned();
    let mut constraints = Vec::new();
    let mut column_start = start;
    for index in top_level_commas(&masked[start..end])
        .map(|index| start + index)
        .chain([end])
    {
        let (column, reference) = translate_column(&statement[column_start..index]);
        if let Some(reference) = reference {
            constraints.push(reference);
        }
        output.push_str(&column);
        if index != end {
            output.push(',');
        }
        column_start = index + 1;
    }
    for constraint in constraints {
        output.push_str(",\n  ");
        output.push_str(&constraint);
    }
    output.push_str(&statement[end..]);
    output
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

fn translate_column(source: &str) -> (String, Option<String>) {
    let tokens = mask_tokens(source, Dialect::Postgres, true);
    let Some(column) = COLUMN.captures(&tokens) else {
        return (source.to_owned(), None);
    };
    let name = column.name("column").expect("required column name");
    if [
        "PRIMARY",
        "UNIQUE",
        "CONSTRAINT",
        "FOREIGN",
        "CHECK",
        "KEY",
        "INDEX",
    ]
    .iter()
    .any(|keyword| name.as_str().eq_ignore_ascii_case(keyword))
    {
        return (source.to_owned(), None);
    }
    let data_type = column.name("type").expect("required column type");
    let mut translated = source.to_owned();
    let reference = INLINE_REFERENCE.captures(&tokens).map(|reference| {
        let reference_range = reference.get(0).expect("complete reference match").range();
        let definition = reference
            .name("reference")
            .expect("required reference clause");
        let prefix = reference.name("name").map_or("", |constraint| {
            &source[constraint.range().start..definition.range().start]
        });
        translated.replace_range(reference_range, "");
        format!(
            "{prefix}FOREIGN KEY ({}) {}",
            &source[name.range()],
            &source[definition.range()]
        )
    });
    match data_type.as_str().to_ascii_uppercase().as_str() {
        "UUID" => translated.replace_range(data_type.range(), "CHAR(36)"),
        "TIMESTAMPTZ" => translated.replace_range(data_type.range(), "TIMESTAMP"),
        "JSONB" => translated.replace_range(data_type.range(), "JSON"),
        _ => {}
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
    } else if ["JSONB", "JSON", "TEXT", "BLOB", "LONGTEXT", "MEDIUMTEXT"]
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
    (translated, reference)
}
