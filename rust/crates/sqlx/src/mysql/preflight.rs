use std::{fmt, sync::LazyLock};

use molecule_api::database::{migration::MigrationPlan, sql_compatibility::SqlFeature};
use regex_lite::Regex;

use super::Mysql;
use crate::migrations::{Dialect, mask};

static UNIQUE_PARTIAL_INDEX: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?is)^\s*CREATE\s+UNIQUE\s+INDEX\b.*\bWHERE\b")
        .expect("fixed unique index pattern")
});
static SET_DEFAULT_ACTION: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?is)^\s*(?:CREATE(?:\s+TEMPORARY)?|ALTER)\s+TABLE\b.*\bON\s+(?:DELETE|UPDATE)\s+SET\s+DEFAULT\b")
        .expect("fixed referential action pattern")
});

/// PostgreSQL-dialect constraints whose behavior MySQL cannot preserve.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum MysqlMigrationRestriction {
    UniquePartialIndex,
    SetDefaultReferentialAction,
}

impl MysqlMigrationRestriction {
    pub fn feature(self) -> SqlFeature {
        match self {
            Self::UniquePartialIndex => SqlFeature::UniquePartialIndex,
            Self::SetDefaultReferentialAction => SqlFeature::FkReferentialAction,
        }
    }

    pub(super) fn description(self) -> &'static str {
        match self {
            Self::UniquePartialIndex => "a unique partial index",
            Self::SetDefaultReferentialAction => "a SET DEFAULT foreign key action",
        }
    }
}

/// A preflight diagnostic that keeps the migration SQL out of errors and logs.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct MysqlMigrationIssue {
    pub file: String,
    pub restriction: MysqlMigrationRestriction,
}

impl fmt::Display for MysqlMigrationIssue {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        let feature = self.restriction.description();
        write!(
            formatter,
            "MySQL cannot apply {feature} in migration {:?}",
            self.file
        )
    }
}

impl Mysql {
    /// Identify unsupported constraints before a caller opens a migration connection.
    pub fn migration_issues(plan: &MigrationPlan) -> Vec<MysqlMigrationIssue> {
        let mut issues = Vec::new();
        for entry in plan.entries() {
            issues.extend(migration_issues(&entry.file, &entry.sql));
        }
        issues
    }
}

pub(super) fn migration_issues(file: &str, sql: &str) -> Vec<MysqlMigrationIssue> {
    let mut issues = Vec::new();
    let code = mask(sql, Dialect::Postgres);
    for statement in code.split(';') {
        for (pattern, restriction) in [
            (
                &*UNIQUE_PARTIAL_INDEX,
                MysqlMigrationRestriction::UniquePartialIndex,
            ),
            (
                &*SET_DEFAULT_ACTION,
                MysqlMigrationRestriction::SetDefaultReferentialAction,
            ),
        ] {
            if pattern.is_match(statement) {
                issues.push(MysqlMigrationIssue {
                    file: file.to_owned(),
                    restriction,
                });
            }
        }
    }
    issues
}
