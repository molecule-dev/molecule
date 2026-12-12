//! Provider-independent table import, progress, and export contracts.

mod client;

use std::collections::BTreeMap;
use std::fmt;
use std::num::NonZeroU32;

use async_trait::async_trait;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use tokio::io::AsyncRead;
use uuid::Uuid;

use crate::bond::Category;

pub use client::{ImportExportClient, ImportExportClientError};

pub const IMPORT_EXPORT: Category<dyn ImportExportProvider> = Category::new("import-export");
pub type ImportRow = Map<String, Value>;

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum FilterOperator {
    Eq,
    Neq,
    Gt,
    Gte,
    Lt,
    Lte,
    In,
    NotIn,
    Between,
    Like,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
pub struct Filter {
    pub field: String,
    pub operator: FilterOperator,
    pub value: Value,
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum SortDirection {
    Asc,
    Desc,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
pub struct OrderBy {
    pub field: String,
    pub direction: SortDirection,
}

#[derive(Clone, Debug, Default, Deserialize, PartialEq, Serialize)]
#[serde(default, rename_all = "camelCase")]
pub struct ExportQuery {
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub filters: Vec<Filter>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub columns: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub order_by: Vec<OrderBy>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub limit: Option<NonZeroU32>,
}

pub type RowValidator<'a> = dyn Fn(&ImportRow) -> bool + Send + Sync + 'a;
pub type ProgressCallback<'a> = dyn Fn(ImportProgress) + Send + Sync + 'a;

#[derive(Default)]
pub struct ImportOptions<'a> {
    pub mapping: BTreeMap<String, String>,
    pub skip_duplicates: bool,
    pub batch_size: Option<NonZeroU32>,
    pub validate_row: Option<&'a RowValidator<'a>>,
    pub on_progress: Option<&'a ProgressCallback<'a>>,
}

pub enum CsvInput<'a> {
    Bytes(&'a [u8]),
    Reader(&'a mut (dyn AsyncRead + Send + Unpin)),
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
pub struct ImportError {
    pub row: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub field: Option<String>,
    pub message: String,
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
pub struct ImportProgress {
    pub processed: usize,
    pub total: usize,
    pub percentage: u8,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportResult {
    pub job_id: Uuid,
    pub total_rows: usize,
    pub imported_rows: usize,
    pub skipped_rows: usize,
    pub errors: Vec<ImportError>,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportJobStatus {
    pub job_id: Uuid,
    #[serde(flatten)]
    pub state: ImportJobState,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "lowercase", tag = "status")]
pub enum ImportJobState {
    Pending,
    Processing {
        #[serde(skip_serializing_if = "Option::is_none")]
        progress: Option<ImportProgress>,
    },
    Completed {
        result: ImportResult,
    },
    Failed {
        error: String,
    },
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum ImportExportError {
    InvalidInput,
    TooManyBytes(usize),
    TooManyRows(usize),
    Unavailable,
}

impl fmt::Display for ImportExportError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::InvalidInput => formatter.write_str("invalid import or export input"),
            Self::TooManyBytes(limit) => write!(
                formatter,
                "This import is larger than {limit} bytes, and was not read past that. Pass a larger maxImportBytes to the provider to import it."
            ),
            Self::TooManyRows(limit) => write!(
                formatter,
                "This CSV has more than {limit} rows, and was not read past that. Pass a larger maxImportRows to the provider to import it."
            ),
            Self::Unavailable => formatter.write_str("import or export storage is unavailable"),
        }
    }
}

impl std::error::Error for ImportExportError {}

#[async_trait]
pub trait ImportExportProvider: Send + Sync {
    async fn import_csv(
        &self,
        table: &str,
        data: CsvInput<'_>,
        options: ImportOptions<'_>,
    ) -> Result<ImportResult, ImportExportError>;
    async fn import_json(
        &self,
        table: &str,
        data: Vec<Value>,
        options: ImportOptions<'_>,
    ) -> Result<ImportResult, ImportExportError>;
    async fn export_csv(
        &self,
        table: &str,
        query: ExportQuery,
    ) -> Result<Vec<u8>, ImportExportError>;
    async fn export_json(
        &self,
        table: &str,
        query: ExportQuery,
    ) -> Result<Vec<ImportRow>, ImportExportError>;
    async fn export_excel(
        &self,
        table: &str,
        query: ExportQuery,
    ) -> Result<Vec<u8>, ImportExportError>;
    async fn get_job_status(&self, job_id: Uuid) -> ImportJobStatus;
}
