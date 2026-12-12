use std::collections::BTreeMap;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};

use async_trait::async_trait;
use molecule_api::bond::{Configure, Registry};
use molecule_api::compliance::{
    COMPLIANCE, ComplianceClient, ComplianceConfig, ComplianceError, ComplianceProvider,
    ConsentUpdate, DataCategory, DeletionOptions, DeletionStatus, ExportFormat, LegalBasis,
};
use molecule_api::i18n::{I18N, TranslateOptions, Translator, Values};
use molecule_api_compliance_gdpr::{Collector, Config, Eraser, Gdpr, Source};
use serde_json::{Value, json};
use tokio::sync::Mutex;

const USER: &str = "rust-user";
const OTHER: &str = "rust-other";

struct Messages;

impl Translator for Messages {
    fn translate(&self, key: &str, _: Option<&Values>, _: TranslateOptions<'_>) -> String {
        format!("rust-{key}")
    }
}

#[tokio::test]
async fn provider_exports_and_erases_only_the_subjects_eligible_data() {
    use DataCategory::*;
    let profile = Fixture::new();
    let billing = Fixture::new();
    let collect_only = Fixture::new();
    let provider = Gdpr::new(Config {
        categories: vec![Profile, Billing, Activity],
        sources: vec![
            profile.source(Profile, true),
            billing.source(Billing, true),
            collect_only.source(Activity, false),
        ],
        ..Config::default()
    });
    let bonds = Registry::default();
    let gdpr = ComplianceClient::new(&bonds);
    assert!(!gdpr.has_provider());
    assert!(bonds.validate_bonds().is_err());
    assert_eq!(
        gdpr.provider().err().unwrap().to_string(),
        "Compliance provider not configured. Call setProvider() first."
    );
    bonds.bond(I18N, Arc::new(Messages));
    assert_eq!(
        gdpr.provider().err().unwrap().to_string(),
        "rust-compliance.error.noProvider"
    );
    let provider: Arc<dyn ComplianceProvider> = Arc::new(provider);
    gdpr.set_provider(provider.clone()).unwrap();
    assert!(gdpr.has_provider());
    assert!(Arc::ptr_eq(&gdpr.provider().unwrap(), &provider));
    bonds.bond(COMPLIANCE, provider.clone());
    assert!(bonds.validate_bonds().is_ok());
    bonds.configure(Configure {
        strict: Some(true),
        ..Configure::default()
    });
    assert!(gdpr.set_provider(provider).is_err());
    assert!(!ComplianceClient::new(&Registry::default()).has_provider());
    let settings = json!({"retentionDays":30,"autoPurge":false,"categories":["profile"]});
    assert_eq!(
        serde_json::to_value(serde_json::from_value::<ComplianceConfig>(settings.clone()).unwrap())
            .unwrap(),
        settings
    );
    assert_eq!(
        serde_json::to_value(DeletionOptions::default()).unwrap(),
        json!({})
    );
    gdpr.set_consent(USER, consent("product", true, None))
        .await
        .unwrap();
    gdpr.set_consent(USER, consent("product", false, None))
        .await
        .unwrap();
    gdpr.set_consent(
        USER,
        consent("billing", true, Some(LegalBasis::LegalObligation)),
    )
    .await
    .unwrap();
    gdpr.set_consent(OTHER, consent("product", true, None))
        .await
        .unwrap();

    let export = gdpr
        .export_user_data(USER, ExportFormat::Csv)
        .await
        .unwrap();
    assert_eq!(export.categories, [Profile, Billing, Activity]);
    assert_eq!(export.data["profile"], json!("rust-user-data"));
    assert_eq!(export.data["consents"][0]["granted"], false);
    let wire = serde_json::to_value(export).unwrap();
    assert_eq!(wire["userId"], USER);
    assert_eq!(wire["format"], "csv");
    assert!(wire["exportedAt"].as_str().unwrap().ends_with('Z'));

    let result = gdpr
        .delete_user_data(USER, DeletionOptions::default())
        .await
        .unwrap();
    assert_eq!(result.status, DeletionStatus::Partial);
    assert_eq!(result.deleted_categories, [Profile]);
    assert_eq!(result.retained_categories, [Billing]);
    assert!(result.completed_at.is_some());
    assert!(profile.collect(USER).await.unwrap().is_null());
    assert_eq!(
        profile.collect(OTHER).await.unwrap(),
        json!("rust-other-data")
    );
    assert_eq!(
        billing.collect(USER).await.unwrap(),
        json!("rust-user-data")
    );
    assert_eq!(
        collect_only.collect(USER).await.unwrap(),
        json!("rust-user-data")
    );
    assert_eq!(
        gdpr.get_consent(USER).await.unwrap().consents[0].purpose,
        "billing"
    );
    assert_eq!(gdpr.get_consent(OTHER).await.unwrap().consents.len(), 1);
    let log = gdpr.get_data_processing_log(USER).await.unwrap();
    assert_eq!(
        log.iter()
            .map(|entry| entry.activity.as_str())
            .collect::<Vec<_>>(),
        [
            "consent_granted",
            "consent_revoked",
            "consent_granted",
            "data_export",
            "data_deletion"
        ]
    );
    assert!(log.iter().all(|entry| entry.user_id == USER));

    let removed = gdpr
        .delete_user_data(
            USER,
            DeletionOptions {
                categories: Some(vec![Billing]),
                retain_legal_obligations: Some(false),
                ..DeletionOptions::default()
            },
        )
        .await
        .unwrap();
    assert_eq!(removed.status, DeletionStatus::Completed);
    assert!(billing.collect(USER).await.unwrap().is_null());
}

#[tokio::test]
async fn provider_reports_unerasable_sources_and_allows_retry_after_failure() {
    let source = Fixture::new();
    source.fail.store(true, Ordering::Relaxed);
    let gdpr = Gdpr::new(Config {
        categories: vec![DataCategory::Profile],
        sources: vec![source.source(DataCategory::Profile, true)],
        ..Config::default()
    });
    gdpr.set_consent(USER, consent("product", true, None))
        .await
        .unwrap();
    assert_eq!(
        gdpr.delete_user_data(USER, DeletionOptions::default())
            .await,
        Err(ComplianceError::Unavailable)
    );
    assert_eq!(gdpr.get_consent(USER).await.unwrap().consents.len(), 1);
    assert_eq!(gdpr.get_data_processing_log(USER).await.unwrap().len(), 1);

    source.fail.store(false, Ordering::Relaxed);
    let result = gdpr
        .delete_user_data(USER, DeletionOptions::default())
        .await
        .unwrap();
    assert_eq!(result.status, DeletionStatus::Completed);
    assert!(gdpr.get_consent(USER).await.unwrap().consents.is_empty());

    let incomplete = Gdpr::new(Config {
        categories: vec![DataCategory::Profile],
        sources: vec![
            source.source(DataCategory::Profile, true),
            Fixture::new().source(DataCategory::Profile, false),
        ],
        ..Config::default()
    });
    let result = incomplete
        .delete_user_data(USER, DeletionOptions::default())
        .await
        .unwrap();
    assert_eq!(result.status, DeletionStatus::Failed);
    assert!(result.deleted_categories.is_empty());
    assert!(
        serde_json::to_value(result)
            .unwrap()
            .get("completedAt")
            .is_none()
    );
}

fn consent(purpose: &str, granted: bool, legal_basis: Option<LegalBasis>) -> ConsentUpdate {
    ConsentUpdate {
        purpose: purpose.into(),
        granted,
        legal_basis,
    }
}

struct Fixture {
    data: Mutex<BTreeMap<&'static str, Value>>,
    fail: AtomicBool,
}

impl Fixture {
    fn new() -> Arc<Self> {
        Arc::new(Self {
            data: Mutex::new(
                [
                    (USER, json!("rust-user-data")),
                    (OTHER, json!("rust-other-data")),
                ]
                .into(),
            ),
            fail: AtomicBool::new(false),
        })
    }

    fn source(self: &Arc<Self>, category: DataCategory, erase: bool) -> Source {
        Source {
            category,
            collector: self.clone(),
            eraser: erase.then(|| self.clone() as Arc<dyn Eraser>),
        }
    }
}

#[async_trait]
impl Collector for Fixture {
    async fn collect(&self, user: &str) -> Result<Value, ComplianceError> {
        Ok(self
            .data
            .lock()
            .await
            .get(user)
            .cloned()
            .unwrap_or(Value::Null))
    }
}

#[async_trait]
impl Eraser for Fixture {
    async fn erase(&self, user: &str) -> Result<(), ComplianceError> {
        if self.fail.load(Ordering::Relaxed) {
            return Err(ComplianceError::Unavailable);
        }
        self.data.lock().await.remove(user);
        Ok(())
    }
}

#[tokio::test]
async fn gdpr_defaults_validation_deduplication_and_mixed_source_atomicity() {
    use DataCategory::*;

    // Blank / whitespace subject IDs are rejected across all 5 methods.
    let default_gdpr = Gdpr::default();
    for bad in ["", "   ", "\t\n"] {
        assert_eq!(
            default_gdpr.export_user_data(bad, ExportFormat::Json).await,
            Err(ComplianceError::InvalidSubject)
        );
        assert_eq!(
            default_gdpr
                .delete_user_data(bad, DeletionOptions::default())
                .await,
            Err(ComplianceError::InvalidSubject)
        );
        assert_eq!(
            default_gdpr.get_consent(bad).await,
            Err(ComplianceError::InvalidSubject)
        );
        assert_eq!(
            default_gdpr
                .set_consent(bad, consent("marketing", true, None))
                .await,
            Err(ComplianceError::InvalidSubject)
        );
        assert_eq!(
            default_gdpr.get_data_processing_log(bad).await,
            Err(ComplianceError::InvalidSubject)
        );
    }

    // Default export covers all 8 categories and omits "consents" when user has none.
    let export = default_gdpr
        .export_user_data(USER, ExportFormat::Json)
        .await
        .unwrap();
    assert_eq!(
        export.categories,
        [
            Profile,
            Activity,
            Preferences,
            Communications,
            Billing,
            Analytics,
            Content,
            Authentication,
        ]
    );
    assert!(export.data.get("consents").is_none());

    // Empty requested categories returns Completed with no deletion log and leaves consents intact.
    default_gdpr
        .set_consent(USER, consent("analytics", true, None))
        .await
        .unwrap();
    let empty_del = default_gdpr
        .delete_user_data(
            USER,
            DeletionOptions {
                categories: Some(Vec::new()),
                ..DeletionOptions::default()
            },
        )
        .await
        .unwrap();
    assert_eq!(empty_del.status, DeletionStatus::Completed);
    assert!(empty_del.deleted_categories.is_empty());
    assert!(empty_del.retained_categories.is_empty());
    assert!(empty_del.completed_at.is_some());
    assert_eq!(
        default_gdpr.get_consent(USER).await.unwrap().consents.len(),
        1
    );

    // Only legally retained categories requested -> Partial with completed_at present and no deletion log.
    let retained_only = default_gdpr
        .delete_user_data(
            USER,
            DeletionOptions {
                categories: Some(vec![Billing]),
                ..DeletionOptions::default()
            },
        )
        .await
        .unwrap();
    assert_eq!(retained_only.status, DeletionStatus::Partial);
    assert!(retained_only.deleted_categories.is_empty());
    assert_eq!(retained_only.retained_categories, [Billing]);
    assert!(retained_only.completed_at.is_some());

    // Deleting Activity alone does not clear consents; deleting Preferences clears them even if skipped.
    let _ = default_gdpr
        .delete_user_data(
            USER,
            DeletionOptions {
                categories: Some(vec![Activity]),
                ..DeletionOptions::default()
            },
        )
        .await
        .unwrap();
    assert_eq!(
        default_gdpr.get_consent(USER).await.unwrap().consents.len(),
        1
    );
    let skipped_prefs = default_gdpr
        .delete_user_data(
            USER,
            DeletionOptions {
                categories: Some(vec![Preferences]),
                ..DeletionOptions::default()
            },
        )
        .await
        .unwrap();
    assert_eq!(skipped_prefs.status, DeletionStatus::Failed);
    assert!(skipped_prefs.completed_at.is_none());
    assert!(
        default_gdpr
            .get_consent(USER)
            .await
            .unwrap()
            .consents
            .is_empty()
    );

    // Mixed erasable + collect-only sources for the SAME category must NOT erase the erasable source
    // while reporting Failed with empty deleted_categories.
    let erasable = Fixture::new();
    let collect_only = Fixture::new();
    let mixed = Gdpr::new(Config {
        categories: vec![Profile],
        default_legal_basis: LegalBasis::LegitimateInterests,
        sources: vec![
            erasable.source(Profile, true),
            collect_only.source(Profile, false),
        ],
        ..Config::default()
    });
    let mixed_result = mixed
        .delete_user_data(USER, DeletionOptions::default())
        .await
        .unwrap();
    assert_eq!(mixed_result.status, DeletionStatus::Failed);
    assert!(mixed_result.deleted_categories.is_empty());
    assert_eq!(
        erasable.collect(USER).await.unwrap(),
        json!("rust-user-data")
    );
    assert!(
        mixed
            .get_data_processing_log(USER)
            .await
            .unwrap()
            .is_empty()
    );

    // Deduplication and custom default_legal_basis + processor metadata.
    let dedup_source = Fixture::new();
    let dedup = Gdpr::new(Config {
        categories: vec![Profile, Activity],
        default_legal_basis: LegalBasis::Contract,
        sources: vec![dedup_source.source(Profile, true)],
        ..Config::default()
    });
    let dedup_result = dedup
        .delete_user_data(
            USER,
            DeletionOptions {
                categories: Some(vec![Profile, Profile]),
                ..DeletionOptions::default()
            },
        )
        .await
        .unwrap();
    assert_eq!(dedup_result.status, DeletionStatus::Completed);
    assert_eq!(dedup_result.deleted_categories, [Profile]);
    let log = dedup.get_data_processing_log(USER).await.unwrap();
    assert_eq!(log.len(), 1);
    assert_eq!(log[0].legal_basis, LegalBasis::Contract);
    assert_eq!(log[0].processor, "gdpr-compliance-provider");
}
