use std::{
    fs::File,
    io::Read,
    path::Path,
    time::{Duration, Instant},
};

use molecule_api::project_archive::Error;
use rusqlite::{
    Connection, OpenFlags,
    hooks::{AuthAction, AuthContext, Authorization},
    types::ValueRef,
};
use tempfile::NamedTempFile;

const SQLITE_TIMEOUT: Duration = Duration::from_secs(30);

struct Schema {
    kind: String,
    name: String,
    sql: String,
}

pub(super) fn export(source: &Path, limit: usize) -> Result<Vec<u8>, Error> {
    let mut database = Connection::open_with_flags(source, OpenFlags::SQLITE_OPEN_READ_ONLY)
        .map_err(unavailable)?;
    configure(&database)?;
    let snapshot = database.transaction().map_err(unavailable)?;
    let schema = {
        let mut query = snapshot
            .prepare(
                "SELECT type, name, sql FROM sqlite_schema WHERE sql IS NOT NULL
             AND (name NOT GLOB 'sqlite_*' OR name = 'sqlite_sequence')
             ORDER BY CASE WHEN type = 'table' THEN 0 ELSE 1 END, rowid",
            )
            .map_err(unavailable)?;
        query
            .query_map([], |row| {
                Ok(Schema {
                    kind: row.get(0)?,
                    name: row.get(1)?,
                    sql: row.get(2)?,
                })
            })
            .map_err(unavailable)?
            .collect::<Result<Vec<_>, _>>()
            .map_err(unavailable)?
    };
    let mut dump = Output {
        bytes: Vec::new(),
        limit,
    };
    dump.push("PRAGMA foreign_keys=OFF;\nBEGIN TRANSACTION;\n")?;
    for object in schema
        .iter()
        .filter(|object| object.kind == "table" && object.name != "sqlite_sequence")
    {
        let kind = object
            .sql
            .split_ascii_whitespace()
            .take(3)
            .collect::<Vec<_>>();
        if kind
            .get(1)
            .is_some_and(|token| token.eq_ignore_ascii_case("virtual"))
        {
            return Err(Error::UnsupportedFormat);
        }
        dump.statement(&object.sql)?;
        table_data(&snapshot, &mut dump, &object.name)?;
    }
    if schema.iter().any(|object| object.name == "sqlite_sequence") {
        dump.statement("DELETE FROM sqlite_sequence")?;
        table_data(&snapshot, &mut dump, "sqlite_sequence")?;
    }
    for object in schema.iter().filter(|object| object.kind != "table") {
        dump.statement(&object.sql)?;
    }
    dump.push("COMMIT;\n")?;
    snapshot.commit().map_err(unavailable)?;
    Ok(dump.bytes)
}

fn table_data(connection: &Connection, dump: &mut Output, table: &str) -> Result<(), Error> {
    let columns = {
        let mut rows = connection
            .prepare("SELECT name FROM pragma_table_xinfo(?1) WHERE hidden = 0 ORDER BY cid")
            .map_err(unavailable)?;
        rows.query_map([table], |row| row.get::<_, String>(0))
            .map_err(unavailable)?
            .collect::<Result<Vec<_>, _>>()
            .map_err(unavailable)?
    };
    if columns.is_empty() {
        return Err(Error::InvalidArtifact);
    }
    let columns = columns
        .iter()
        .map(|column| identifier(column))
        .collect::<Vec<_>>()
        .join(",");
    let table = identifier(table);
    let mut query = connection
        .prepare(&format!("SELECT {columns} FROM {table}"))
        .map_err(unavailable)?;
    let width = query.column_count();
    let mut rows = query.query([]).map_err(unavailable)?;
    let prefix = format!("INSERT INTO {table}({columns}) VALUES(");
    while let Some(row) = rows.next().map_err(unavailable)? {
        dump.push(&prefix)?;
        for index in 0..width {
            if index > 0 {
                dump.push(",")?;
            }
            dump.value(row.get_ref(index).map_err(unavailable)?)?;
        }
        dump.push(");\n")?;
    }
    Ok(())
}

pub(super) fn import(
    source: &Path,
    target_parent: &Path,
    limit: usize,
) -> Result<NamedTempFile, Error> {
    let mut bytes = Vec::new();
    File::open(source)
        .map_err(|_| Error::Unavailable)?
        .take((limit as u64).saturating_add(1))
        .read_to_end(&mut bytes)
        .map_err(|_| Error::Unavailable)?;
    if bytes.len() > limit {
        return Err(Error::SizeLimit);
    }
    let sql = std::str::from_utf8(&bytes).map_err(|_| Error::InvalidArtifact)?;
    if sql.trim().is_empty() {
        return Err(Error::InvalidArtifact);
    }
    let file = tempfile::Builder::new()
        .prefix(".rust-sqlite-restore-")
        .tempfile_in(target_parent)
        .map_err(|_| Error::Unavailable)?;
    let database = Connection::open(file.path()).map_err(unavailable)?;
    configure(&database)?;
    database
        .pragma_update(None, "trusted_schema", false)
        .map_err(unavailable)?;
    database.authorizer(Some(restore_action));
    database
        .execute_batch(sql)
        .map_err(|_| Error::InvalidArtifact)?;
    database.authorizer(None::<fn(AuthContext<'_>) -> Authorization>);
    if !database.is_autocommit() {
        return Err(Error::InvalidArtifact);
    }
    let check: String = database
        .pragma_query_value(None, "quick_check", |row| row.get(0))
        .map_err(|_| Error::InvalidArtifact)?;
    if check != "ok" {
        return Err(Error::InvalidArtifact);
    }
    database.close().map_err(|_| Error::Unavailable)?;
    file.as_file().sync_all().map_err(|_| Error::Unavailable)?;
    Ok(file)
}

fn configure(database: &Connection) -> Result<(), Error> {
    database.busy_timeout(SQLITE_TIMEOUT).map_err(unavailable)?;
    let started = Instant::now();
    database.progress_handler(10_000, Some(move || started.elapsed() > SQLITE_TIMEOUT));
    Ok(())
}

fn restore_action(context: AuthContext<'_>) -> Authorization {
    if context.database_name.is_some_and(|name| name != "main") {
        return Authorization::Deny;
    }
    match context.action {
        AuthAction::CreateIndex { .. }
        | AuthAction::CreateTable { .. }
        | AuthAction::CreateTrigger { .. }
        | AuthAction::CreateView { .. }
        | AuthAction::Read { .. }
        | AuthAction::Select
        | AuthAction::Insert { .. }
        | AuthAction::Update { .. }
        | AuthAction::Transaction { .. }
        | AuthAction::Reindex { .. }
        | AuthAction::Recursive => Authorization::Allow,
        AuthAction::Delete {
            table_name: "sqlite_sequence",
        } => Authorization::Allow,
        AuthAction::Function { function_name }
            if !function_name.eq_ignore_ascii_case("load_extension") =>
        {
            Authorization::Allow
        }
        AuthAction::Pragma {
            pragma_name: "foreign_keys",
            pragma_value: Some(value),
        } if value.eq_ignore_ascii_case("off") || value == "0" => Authorization::Allow,
        _ => Authorization::Deny,
    }
}

struct Output {
    bytes: Vec<u8>,
    limit: usize,
}

impl Output {
    fn push(&mut self, value: &str) -> Result<(), Error> {
        if value.len() > self.limit.saturating_sub(self.bytes.len()) {
            return Err(Error::SizeLimit);
        }
        self.bytes.extend_from_slice(value.as_bytes());
        Ok(())
    }

    fn statement(&mut self, sql: &str) -> Result<(), Error> {
        self.push(sql)?;
        self.push(";\n")
    }

    fn hex_literal(&mut self, bytes: &[u8]) -> Result<(), Error> {
        if bytes.len().saturating_mul(2) > self.limit.saturating_sub(self.bytes.len()) {
            return Err(Error::SizeLimit);
        }
        self.push("X'")?;
        for chunk in bytes.chunks(1024) {
            self.push(&hex::encode(chunk))?;
        }
        self.push("'")
    }

    fn value(&mut self, value: ValueRef<'_>) -> Result<(), Error> {
        match value {
            ValueRef::Null => self.push("NULL"),
            ValueRef::Integer(number) => self.push(&number.to_string()),
            ValueRef::Real(number) if number.is_infinite() => {
                self.push(if number.is_sign_negative() {
                    "-9e999"
                } else {
                    "9e999"
                })
            }
            ValueRef::Real(number) => self.push(&format!("{number:?}")),
            ValueRef::Blob(bytes) => self.hex_literal(bytes),
            ValueRef::Text(bytes) => {
                if let Ok(value) = std::str::from_utf8(bytes)
                    && !value.contains('\0')
                {
                    self.push("'")?;
                    let mut pieces = value.split('\'');
                    self.push(pieces.next().unwrap_or_default())?;
                    for piece in pieces {
                        self.push("''")?;
                        self.push(piece)?;
                    }
                    self.push("'")
                } else {
                    self.push("CAST(")?;
                    self.hex_literal(bytes)?;
                    self.push(" AS TEXT)")
                }
            }
        }
    }
}

fn identifier(value: &str) -> String {
    format!("\"{}\"", value.replace('"', "\"\""))
}

fn unavailable(_error: rusqlite::Error) -> Error {
    Error::Unavailable
}
