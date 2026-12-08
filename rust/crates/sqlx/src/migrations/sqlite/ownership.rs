use std::{collections::BTreeMap, sync::OnceLock};

use molecule_api::database::migration::{MigrationPlan, MigrationWarning, MigrationWarningKind};
use regex_lite::Regex;

use super::{Dialect, IDENTIFIER, identifier, mask, mask_tokens, translate};
use crate::{FailureReporter, Operation};

struct Column {
    name: String,
    definition: String,
}

struct Table {
    name: String,
    columns: Vec<Column>,
}

pub(crate) struct TableOwnership<'a> {
    owners: BTreeMap<String, &'a str>,
    files: BTreeMap<&'a str, Vec<Table>>,
}

impl<'a> TableOwnership<'a> {
    pub fn from_plan(plan: &'a MigrationPlan) -> Self {
        let mut owners = BTreeMap::new();
        let mut files = BTreeMap::new();
        for migration in plan.entries() {
            let tables = declared_tables(&translate(&migration.sql));
            for table in &tables {
                owners
                    .entry(table.name.to_ascii_lowercase())
                    .or_insert(migration.file.as_str());
            }
            files.insert(migration.file.as_str(), tables);
        }
        Self { owners, files }
    }
}

pub(crate) async fn reconcile(
    connection: &mut sqlx::SqliteConnection,
    ownership: &TableOwnership<'_>,
    file: &str,
    key: &str,
    warnings: &mut Vec<MigrationWarning>,
    reporter: &FailureReporter,
) -> Result<(), sqlx::Error> {
    for table in &ownership.files[file] {
        let existing: Vec<String> = sqlx::query_scalar("SELECT name FROM pragma_table_xinfo($1)")
            .bind(&table.name)
            .fetch_all(&mut *connection)
            .await?;
        if existing.is_empty() {
            continue;
        }
        let owner = ownership.owners[&table.name.to_ascii_lowercase()];
        let quoted_table = table.name.replace('"', "\"\"");
        for column in &table.columns {
            if existing
                .iter()
                .any(|name| name.eq_ignore_ascii_case(&column.name))
            {
                continue;
            }
            let reason = if owner != file {
                MigrationWarningKind::OwnedBy {
                    file: owner.to_owned(),
                }
            } else if !addable(&column.definition) {
                MigrationWarningKind::RequiresExplicitAlter
            } else {
                let sql = format!(
                    "ALTER TABLE \"{quoted_table}\" ADD COLUMN {}",
                    column.definition
                );
                match sqlx::query(&sql).execute(&mut *connection).await {
                    Ok(_) => continue,
                    Err(error) if rejected_column_definition(&error) => {
                        reporter.driver(Operation::Migrate, error);
                        MigrationWarningKind::RequiresExplicitAlter
                    }
                    Err(error) => return Err(error),
                }
            };
            warnings.push(MigrationWarning {
                file: key.to_owned(),
                table: table.name.clone(),
                column: column.name.clone(),
                reason,
            });
        }
    }
    Ok(())
}

fn rejected_column_definition(error: &sqlx::Error) -> bool {
    error
        .as_database_error()
        .and_then(|error| error.code())
        .is_some_and(|code| {
            code.parse::<i32>()
                .is_ok_and(|code| matches!(code & 0xff, 1 | 19))
        })
}

fn addable(definition: &str) -> bool {
    static UNSUPPORTED: OnceLock<Regex> = OnceLock::new();
    static NOT_NULL: OnceLock<Regex> = OnceLock::new();
    static DEFAULT: OnceLock<Regex> = OnceLock::new();
    let unsupported =
        UNSUPPORTED.get_or_init(|| Regex::new(r"(?i)\b(?:PRIMARY\s+KEY|UNIQUE)\b").unwrap());
    let not_null = NOT_NULL.get_or_init(|| Regex::new(r"(?i)\bNOT\s+NULL\b").unwrap());
    let default = DEFAULT.get_or_init(|| Regex::new(r"(?i)\bDEFAULT\b").unwrap());
    let sql = mask(definition, Dialect::Sqlite);
    !unsupported.is_match(&sql) && (!not_null.is_match(&sql) || default.is_match(&sql))
}

fn declared_tables(sql: &str) -> Vec<Table> {
    static CREATE: OnceLock<Regex> = OnceLock::new();
    let create = CREATE.get_or_init(|| {
        Regex::new(&format!(
            r"(?i)^\s*CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\s+(?<name>{IDENTIFIER})\s*\("
        ))
        .unwrap()
    });
    let boundaries = mask(sql, Dialect::Sqlite);
    let tokens = mask_tokens(sql, Dialect::Sqlite, true);
    let mut offset = 0;
    boundaries
        .split_inclusive(';')
        .filter_map(|statement| {
            let start = offset;
            offset += statement.len();
            let capture = create.captures(&tokens[start..offset])?;
            let name = capture.name("name")?;
            let body = start + capture.get(0)?.end();
            let columns = column_definitions(sql, &boundaries, &tokens, body, offset)?;
            Some(Table {
                name: identifier(&sql[start + name.start()..start + name.end()]).into_owned(),
                columns,
            })
        })
        .collect()
}

fn column_definitions(
    sql: &str,
    boundaries: &str,
    tokens: &str,
    body: usize,
    end: usize,
) -> Option<Vec<Column>> {
    static COLUMN: OnceLock<Regex> = OnceLock::new();
    let column = COLUMN
        .get_or_init(|| Regex::new(&format!(r"(?i)^\s*(?<name>{IDENTIFIER})(?:\s|$)")).unwrap());
    let mut columns = Vec::new();
    let mut start = body;
    let mut depth = 0;
    for position in body..end {
        let byte = boundaries.as_bytes()[position];
        if depth == 0 && matches!(byte, b',' | b')') {
            if let Some(group) = column
                .captures(&tokens[start..position])
                .and_then(|group| group.name("name"))
            {
                let name = &sql[start + group.start()..start + group.end()];
                if !matches!(
                    name.to_ascii_uppercase().as_str(),
                    "CONSTRAINT" | "PRIMARY" | "UNIQUE" | "FOREIGN" | "CHECK"
                ) {
                    columns.push(Column {
                        name: identifier(name).into_owned(),
                        definition: sql[start + group.start()..position].trim_end().to_owned(),
                    });
                }
            }
            if byte == b')' {
                return Some(columns);
            }
            start = position + 1;
        } else if byte == b'(' {
            depth += 1;
        } else if byte == b')' {
            depth -= 1;
        }
    }
    None
}
