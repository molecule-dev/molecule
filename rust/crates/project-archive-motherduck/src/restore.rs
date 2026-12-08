use std::{
    collections::{BTreeMap, BTreeSet},
    ops::ControlFlow,
    path::{Path, PathBuf},
};

use molecule_api::{database::Database, project_archive::Error};
use sqlparser::{
    ast::{
        CopyOption, CopySource, CopyTarget, Expr, ObjectName, Query, SchemaName, Statement, Visit,
        Visitor,
    },
    dialect::DuckDbDialect,
    parser::Parser,
};

pub(super) fn plan(
    schema: &str,
    load: &str,
    files: &BTreeMap<String, PathBuf>,
    scratch: &Path,
) -> Result<Vec<String>, Error> {
    let mut plan = Vec::new();
    for command in parse(schema)? {
        let allowed = match &command {
            Statement::CreateTable(table) => {
                local(&table.name)
                    && !table.or_replace
                    && !table.temporary
                    && !table.external
                    && table.location.is_none()
                    && table.query.is_none()
                    && table.like.is_none()
                    && table.clone.is_none()
            }
            Statement::CreateSchema {
                schema_name: SchemaName::Simple(name),
                with: None,
                options: None,
                ..
            } => name.0.len() == 1 && local(name),
            Statement::CreateSequence {
                temporary: false,
                name,
                owned_by: None,
                ..
            }
            | Statement::CreateType { name, .. } => local(name),
            Statement::CreateIndex(index) => {
                local(&index.table_name) && index.name.as_ref().is_none_or(local)
            }
            _ => false,
        };
        if !allowed || command.visit(&mut Scope).is_break() {
            return Err(Error::InvalidArtifact);
        }
        plan.push(command.to_string());
    }

    let mut copied = BTreeSet::new();
    for command in parse(load)? {
        let Statement::Copy {
            source:
                CopySource::Table {
                    table_name,
                    columns,
                },
            to: false,
            target: CopyTarget::File { filename },
            options,
            legacy_options,
            values,
        } = command
        else {
            return Err(Error::InvalidArtifact);
        };
        if !local(&table_name)
            || !legacy_options.is_empty()
            || !values.is_empty()
            || !matches!(options.as_slice(), [CopyOption::Format(kind)] if kind.value.eq_ignore_ascii_case("parquet"))
        {
            return Err(Error::InvalidArtifact);
        }

        let source = Path::new(&filename);
        let file = files
            .keys()
            .filter(|file| file.ends_with(".parquet") && source.ends_with(file));
        let matches = file.collect::<Vec<_>>();
        let [file] = matches.as_slice() else {
            return Err(Error::InvalidArtifact);
        };
        if !copied.insert((*file).as_str()) {
            return Err(Error::DuplicatePath);
        }
        let columns = if columns.is_empty() {
            String::new()
        } else {
            let list = columns
                .into_iter()
                .map(|column| column.to_string())
                .collect::<Vec<_>>();
            format!(" ({})", list.join(", "))
        };
        plan.push(format!(
            "COPY {table_name}{columns} FROM {} (FORMAT PARQUET)",
            super::files::literal(&scratch.join(file))?
        ));
    }
    if copied.len()
        != files
            .keys()
            .filter(|file| file.ends_with(".parquet"))
            .count()
    {
        return Err(Error::MissingPart);
    }
    Ok(plan)
}

fn parse(sql: &str) -> Result<Vec<Statement>, Error> {
    Parser::parse_sql(&DuckDbDialect, sql).map_err(|_| Error::InvalidArtifact)
}

fn local(name: &ObjectName) -> bool {
    (1..=2).contains(&name.0.len()) && name.0.iter().all(|part| part.as_ident().is_some())
}

struct Scope;

impl Visitor for Scope {
    type Break = ();

    fn pre_visit_query(&mut self, _: &Query) -> ControlFlow<()> {
        ControlFlow::Break(())
    }

    fn pre_visit_relation(&mut self, relation: &ObjectName) -> ControlFlow<()> {
        if local(relation) {
            ControlFlow::Continue(())
        } else {
            ControlFlow::Break(())
        }
    }

    fn pre_visit_expr(&mut self, expression: &Expr) -> ControlFlow<()> {
        if let Expr::Function(function) = expression {
            let [part] = function.name.0.as_slice() else {
                return ControlFlow::Break(());
            };
            let Some(name) = part.as_ident() else {
                return ControlFlow::Break(());
            };
            if !matches!(
                name.value.to_ascii_lowercase().as_str(),
                "now"
                    | "current_timestamp"
                    | "current_date"
                    | "uuid"
                    | "gen_random_uuid"
                    | "length"
                    | "lower"
                    | "upper"
                    | "trim"
            ) {
                return ControlFlow::Break(());
            }
        }
        ControlFlow::Continue(())
    }
}

pub(super) async fn apply(database: &dyn Database, statements: &[String]) -> Result<(), Error> {
    let mut transaction = database.begin().await.map_err(|_| Error::Unavailable)?;
    for command in statements {
        if transaction.query(command, &[]).await.is_err() {
            transaction
                .rollback()
                .await
                .map_err(|_| Error::Unavailable)?;
            return Err(Error::InvalidArtifact);
        }
    }
    transaction.commit().await.map_err(|_| Error::Unavailable)
}
