use std::{fmt, sync::Arc};

use serde_json::Value;
use uuid::Uuid;

use super::{
    CsvInput, ExportQuery, IMPORT_EXPORT, ImportExportError, ImportExportProvider, ImportJobStatus,
    ImportOptions, ImportResult, ImportRow,
};
use crate::{
    bond::{AlreadyBonded, MissingBond, Registry},
    i18n::{TranslateOptions, translate},
};

/// Use the import and export provider configured for one application.
pub struct ImportExportClient<'a>(&'a Registry);

impl<'a> ImportExportClient<'a> {
    pub fn new(registry: &'a Registry) -> Self {
        registry.expect_bond(IMPORT_EXPORT);
        Self(registry)
    }

    pub fn set_provider(
        &self,
        provider: Arc<dyn ImportExportProvider>,
    ) -> Result<(), AlreadyBonded> {
        self.0.register(IMPORT_EXPORT, provider).map(|_| ())
    }

    pub fn has_provider(&self) -> bool {
        self.0.is_bonded(IMPORT_EXPORT)
    }

    pub fn provider(&self) -> Result<Arc<dyn ImportExportProvider>, ImportExportClientError> {
        self.0.require(IMPORT_EXPORT).map_err(|source| ImportExportClientError::NotConfigured {
            message: translate(self.0, "importExport.error.noProvider", None, TranslateOptions {
                default_value: Some(
                    "ImportExport provider not configured. Bond one first using bond('import-export', provider).",
                ),
                ..TranslateOptions::default()
            }),
            source,
        })
    }

    pub async fn import_csv(
        &self,
        table: &str,
        data: CsvInput<'_>,
        options: ImportOptions<'_>,
    ) -> Result<ImportResult, ImportExportClientError> {
        Ok(self.provider()?.import_csv(table, data, options).await?)
    }

    pub async fn import_json(
        &self,
        table: &str,
        data: Vec<Value>,
        options: ImportOptions<'_>,
    ) -> Result<ImportResult, ImportExportClientError> {
        Ok(self.provider()?.import_json(table, data, options).await?)
    }

    pub async fn export_csv(
        &self,
        table: &str,
        query: ExportQuery,
    ) -> Result<Vec<u8>, ImportExportClientError> {
        Ok(self.provider()?.export_csv(table, query).await?)
    }

    pub async fn export_json(
        &self,
        table: &str,
        query: ExportQuery,
    ) -> Result<Vec<ImportRow>, ImportExportClientError> {
        Ok(self.provider()?.export_json(table, query).await?)
    }

    pub async fn export_excel(
        &self,
        table: &str,
        query: ExportQuery,
    ) -> Result<Vec<u8>, ImportExportClientError> {
        Ok(self.provider()?.export_excel(table, query).await?)
    }

    pub async fn job_status(&self, id: Uuid) -> Result<ImportJobStatus, ImportExportClientError> {
        Ok(self.provider()?.get_job_status(id).await)
    }
}

#[derive(Debug)]
pub enum ImportExportClientError {
    NotConfigured {
        message: String,
        source: MissingBond,
    },
    Provider(ImportExportError),
}

impl From<ImportExportError> for ImportExportClientError {
    fn from(error: ImportExportError) -> Self {
        Self::Provider(error)
    }
}

impl fmt::Display for ImportExportClientError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::NotConfigured { message, .. } => formatter.write_str(message),
            Self::Provider(error) => error.fmt(formatter),
        }
    }
}

impl std::error::Error for ImportExportClientError {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        match self {
            Self::NotConfigured { source, .. } => Some(source),
            Self::Provider(error) => Some(error),
        }
    }
}
