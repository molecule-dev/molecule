use std::{fmt, sync::Arc};

use super::{
    COMPLIANCE, ComplianceError, ComplianceProvider, ConsentRecord, ConsentUpdate, DeletionOptions,
    DeletionResult, ExportFormat, ProcessingLogEntry, UserDataExport,
};
use crate::{
    bond::{AlreadyBonded, MissingBond, Registry},
    i18n::{TranslateOptions, translate},
};

/// Data portability and consent through the provider in one application.
pub struct ComplianceClient<'a>(&'a Registry);

impl<'a> ComplianceClient<'a> {
    pub fn new(registry: &'a Registry) -> Self {
        registry.expect_bond(COMPLIANCE);
        Self(registry)
    }

    pub fn set_provider(&self, provider: Arc<dyn ComplianceProvider>) -> Result<(), AlreadyBonded> {
        self.0.register(COMPLIANCE, provider).map(|_| ())
    }

    pub fn has_provider(&self) -> bool {
        self.0.is_bonded(COMPLIANCE)
    }

    pub fn provider(&self) -> Result<Arc<dyn ComplianceProvider>, ComplianceClientError> {
        self.0
            .require(COMPLIANCE)
            .map_err(|source| ComplianceClientError::NotConfigured {
                message: translate(
                    self.0,
                    "compliance.error.noProvider",
                    None,
                    TranslateOptions {
                        default_value: Some(
                            "Compliance provider not configured. Call setProvider() first.",
                        ),
                        ..TranslateOptions::default()
                    },
                ),
                source,
            })
    }

    pub async fn export_user_data(
        &self,
        user: &str,
        format: ExportFormat,
    ) -> Result<UserDataExport, ComplianceClientError> {
        Ok(self.provider()?.export_user_data(user, format).await?)
    }

    pub async fn delete_user_data(
        &self,
        user: &str,
        options: DeletionOptions,
    ) -> Result<DeletionResult, ComplianceClientError> {
        Ok(self.provider()?.delete_user_data(user, options).await?)
    }

    pub async fn get_consent(&self, user: &str) -> Result<ConsentRecord, ComplianceClientError> {
        Ok(self.provider()?.get_consent(user).await?)
    }

    pub async fn set_consent(
        &self,
        user: &str,
        consent: ConsentUpdate,
    ) -> Result<(), ComplianceClientError> {
        Ok(self.provider()?.set_consent(user, consent).await?)
    }

    pub async fn get_data_processing_log(
        &self,
        user: &str,
    ) -> Result<Vec<ProcessingLogEntry>, ComplianceClientError> {
        Ok(self.provider()?.get_data_processing_log(user).await?)
    }
}

#[derive(Debug)]
pub enum ComplianceClientError {
    NotConfigured {
        source: MissingBond,
        message: String,
    },
    Provider(ComplianceError),
}

impl From<ComplianceError> for ComplianceClientError {
    fn from(error: ComplianceError) -> Self {
        Self::Provider(error)
    }
}

impl fmt::Display for ComplianceClientError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::NotConfigured { message, .. } => formatter.write_str(message),
            Self::Provider(error) => error.fmt(formatter),
        }
    }
}

impl std::error::Error for ComplianceClientError {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        match self {
            Self::NotConfigured { source, .. } => Some(source),
            Self::Provider(error) => Some(error),
        }
    }
}
