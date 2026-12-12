//! Configurable GDPR collectors and per-subject consent records.

use std::collections::{HashMap, HashSet};
use std::sync::Arc;

use async_trait::async_trait;
use chrono::{DateTime, Utc};
use molecule_api::compliance::{
    ComplianceError, ComplianceProvider, ConsentEntry, ConsentRecord, ConsentUpdate, DataCategory,
    DeletionOptions, DeletionResult, DeletionStatus, ExportFormat, LegalBasis, ProcessingLogEntry,
    UserDataExport,
};
use serde_json::{Map, Value};
use tokio::sync::Mutex;
use uuid::Uuid;

#[async_trait]
pub trait Collector: Send + Sync {
    async fn collect(&self, user: &str) -> Result<Value, ComplianceError>;
}

#[async_trait]
pub trait Eraser: Send + Sync {
    /// Erasure may be called again after a failure in another source.
    async fn erase(&self, user: &str) -> Result<(), ComplianceError>;
}

#[derive(Clone)]
pub struct Source {
    pub category: DataCategory,
    pub collector: Arc<dyn Collector>,
    pub eraser: Option<Arc<dyn Eraser>>,
}

#[derive(Clone)]
pub struct Config {
    pub categories: Vec<DataCategory>,
    pub legal_obligation_categories: Vec<DataCategory>,
    pub default_legal_basis: LegalBasis,
    pub sources: Vec<Source>,
}

impl Default for Config {
    fn default() -> Self {
        use DataCategory::*;

        Self {
            categories: vec![
                Profile,
                Activity,
                Preferences,
                Communications,
                Billing,
                Analytics,
                Content,
                Authentication,
            ],
            legal_obligation_categories: vec![Billing],
            default_legal_basis: LegalBasis::Consent,
            sources: Vec::new(),
        }
    }
}

#[derive(Default)]
struct Subject {
    consents: Vec<ConsentEntry>,
    log: Vec<ProcessingLogEntry>,
}

#[derive(Default)]
pub struct Gdpr {
    config: Config,
    subjects: Mutex<HashMap<String, Subject>>,
}

impl Gdpr {
    pub fn new(config: Config) -> Self {
        Self {
            config,
            subjects: Mutex::default(),
        }
    }

    fn processing(
        &self,
        user: &str,
        activity: &str,
        category: DataCategory,
        timestamp: DateTime<Utc>,
    ) -> ProcessingLogEntry {
        ProcessingLogEntry {
            id: Uuid::new_v4().to_string(),
            user_id: user.into(),
            activity: activity.into(),
            category,
            legal_basis: self.config.default_legal_basis,
            processor: "gdpr-compliance-provider".into(),
            timestamp,
            details: None,
        }
    }
}

#[async_trait]
impl ComplianceProvider for Gdpr {
    async fn export_user_data(
        &self,
        user: &str,
        format: ExportFormat,
    ) -> Result<UserDataExport, ComplianceError> {
        validate_subject(user)?;
        let categories = self.config.categories.clone();
        let mut data = Map::new();
        for source in &self.config.sources {
            if categories.contains(&source.category) {
                data.insert(
                    source.category.as_str().into(),
                    source.collector.collect(user).await?,
                );
            }
        }
        let mut subjects = self.subjects.lock().await;
        let subject = subjects.entry(user.into()).or_default();
        if !subject.consents.is_empty() {
            let consents = serde_json::to_value(&subject.consents)
                .map_err(|_| ComplianceError::Unavailable)?;
            data.insert("consents".into(), consents);
        }
        let exported_at = Utc::now();
        subject
            .log
            .push(self.processing(user, "data_export", DataCategory::Profile, exported_at));
        Ok(UserDataExport {
            user_id: user.into(),
            exported_at,
            format,
            data,
            categories,
        })
    }

    async fn delete_user_data(
        &self,
        user: &str,
        options: DeletionOptions,
    ) -> Result<DeletionResult, ComplianceError> {
        validate_subject(user)?;
        let requested_at = Utc::now();
        let requested = options
            .categories
            .as_deref()
            .unwrap_or(&self.config.categories);
        let retain_legal = options.retain_legal_obligations.unwrap_or(true);
        let mut deleted = Vec::new();
        let mut retained = Vec::new();
        let mut skipped = Vec::new();
        let mut seen = HashSet::new();
        for category in requested
            .iter()
            .copied()
            .filter(|category| seen.insert(*category))
        {
            if retain_legal && self.config.legal_obligation_categories.contains(&category) {
                retained.push(category);
                continue;
            }

            let mut erasers = Vec::new();
            let mut collect_only = false;
            for source in &self.config.sources {
                if source.category != category {
                    continue;
                }
                match &source.eraser {
                    Some(eraser) => erasers.push(eraser),
                    None => collect_only = true,
                }
            }
            if !erasers.is_empty() && !collect_only {
                for eraser in erasers {
                    eraser.erase(user).await?;
                }
                deleted.push(category);
            } else {
                skipped.push(category);
            }
        }

        let status = match (deleted.is_empty(), skipped.is_empty(), retained.is_empty()) {
            (true, false, _) => DeletionStatus::Failed,
            (false, false, _) | (true, true, false) => DeletionStatus::Partial,
            (_, true, _) => DeletionStatus::Completed,
        };
        let mut subjects = self.subjects.lock().await;
        if deleted
            .iter()
            .chain(&skipped)
            .any(|category| matches!(category, DataCategory::Profile | DataCategory::Preferences))
            && let Some(subject) = subjects.get_mut(user)
        {
            subject.consents.retain(|entry| {
                !retained.is_empty() && entry.legal_basis == Some(LegalBasis::LegalObligation)
            });
        }
        let now = Utc::now();
        if let Some(category) = deleted.first() {
            subjects
                .entry(user.into())
                .or_default()
                .log
                .push(self.processing(user, "data_deletion", *category, now));
        }
        Ok(DeletionResult {
            user_id: user.into(),
            status,
            deleted_categories: deleted,
            retained_categories: retained,
            requested_at,
            completed_at: (status != DeletionStatus::Failed).then_some(now),
        })
    }

    async fn get_consent(&self, user: &str) -> Result<ConsentRecord, ComplianceError> {
        validate_subject(user)?;
        let subjects = self.subjects.lock().await;
        let consents = subjects
            .get(user)
            .map_or_else(Vec::new, |subject| subject.consents.clone());
        let updated_at = consents
            .iter()
            .map(|entry| entry.updated_at)
            .max()
            .unwrap_or_else(Utc::now);
        Ok(ConsentRecord {
            user_id: user.into(),
            consents,
            updated_at,
        })
    }

    async fn set_consent(&self, user: &str, consent: ConsentUpdate) -> Result<(), ComplianceError> {
        validate_subject(user)?;
        let mut subjects = self.subjects.lock().await;
        let subject = subjects.entry(user.into()).or_default();
        let now = Utc::now();
        let activity = if consent.granted {
            "consent_granted"
        } else {
            "consent_revoked"
        };
        let entry = ConsentEntry {
            purpose: consent.purpose,
            granted: consent.granted,
            updated_at: now,
            legal_basis: consent.legal_basis,
        };
        if let Some(previous) = subject
            .consents
            .iter_mut()
            .find(|previous| previous.purpose == entry.purpose)
        {
            *previous = entry;
        } else {
            subject.consents.push(entry);
        }
        subject
            .log
            .push(self.processing(user, activity, DataCategory::Preferences, now));
        Ok(())
    }

    async fn get_data_processing_log(
        &self,
        user: &str,
    ) -> Result<Vec<ProcessingLogEntry>, ComplianceError> {
        validate_subject(user)?;
        let subjects = self.subjects.lock().await;
        Ok(subjects
            .get(user)
            .map_or_else(Vec::new, |subject| subject.log.clone()))
    }
}

fn validate_subject(user: &str) -> Result<(), ComplianceError> {
    if user.trim().is_empty() {
        return Err(ComplianceError::InvalidSubject);
    }
    Ok(())
}
