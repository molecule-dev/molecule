use std::sync::{Arc, Mutex};

use async_trait::async_trait;
use molecule_api::{
    bond::{Configure, Registry},
    http::HttpError,
    moderation::{
        Config, ContentModeration, CreateReport, ImageOptions, ModerationCategory, ModerationError,
        ModerationProviders, ModerationResult, Options, Report, ReportPage, ReportQuery,
        ReportStatus, Resolution, ResolutionAction,
    },
};
use serde_json::{json, to_value};

#[derive(Default)]
struct Reports(Mutex<Option<Report>>);

#[async_trait]
impl ContentModeration for Reports {
    fn name(&self) -> &'static str {
        "rust-report-fixture"
    }

    async fn check(
        &self,
        _text: &str,
        _options: &Options,
    ) -> Result<ModerationResult, ModerationError> {
        Ok(ModerationResult {
            flagged: false,
            categories: Vec::new(),
            reasoning: None,
        })
    }
    async fn check_image(
        &self,
        image: &[u8],
        mime_type: Option<&str>,
        _options: &Options,
    ) -> Result<ModerationResult, ModerationError> {
        assert_eq!(image, b"rust-image");
        assert_eq!(mime_type, Some("image/png"));
        Ok(ModerationResult {
            flagged: false,
            categories: Vec::new(),
            reasoning: Some("rust-image-checked".to_owned()),
        })
    }
    async fn report(&self, submission: CreateReport) -> Result<Report, ModerationError> {
        let report = Report {
            id: "rust-report".to_owned(),
            submission,
            status: ReportStatus::Pending,
            resolution: None,
            resolved_by: None,
            created_at: "2026-05-12T08:00:00.000Z".to_owned(),
            updated_at: "2026-05-12T08:00:00.000Z".to_owned(),
        };
        *self.0.lock().unwrap() = Some(report.clone());
        Ok(report)
    }

    async fn reports(&self, query: &ReportQuery) -> Result<ReportPage, ModerationError> {
        let data: Vec<_> = self
            .0
            .lock()
            .unwrap()
            .iter()
            .filter(|report| query.status.is_none_or(|status| report.status == status))
            .cloned()
            .collect();
        Ok(ReportPage {
            total: data.len() as u64,
            data,
            limit: query.limit.unwrap_or(20),
            offset: query.offset.unwrap_or(0),
        })
    }

    async fn resolve_report(
        &self,
        id: &str,
        resolution: Resolution,
    ) -> Result<(), ModerationError> {
        let mut stored = self.0.lock().unwrap();
        let report = stored
            .as_mut()
            .filter(|report| report.id == id)
            .ok_or(HttpError::Rejected(404))?;
        report.status = match resolution.action {
            ResolutionAction::Dismiss => ReportStatus::Dismissed,
            ResolutionAction::Approve | ResolutionAction::Reject => ReportStatus::Resolved,
        };
        report.resolution = resolution.reason;
        report.resolved_by = Some(resolution.resolved_by);
        Ok(())
    }
}

#[tokio::test]
async fn moderation_registry_independently_bonds_reports_and_optional_classification() {
    let registry = Registry::default();
    registry.configure(Configure {
        strict: Some(true),
        ..Configure::default()
    });
    let other_registry = Registry::default();
    let moderation = ModerationProviders::new(&registry);
    let other = ModerationProviders::new(&other_registry);
    assert!(!moderation.has_provider());
    assert!(!moderation.has_classifier());
    assert!(moderation.provider().is_none());
    assert!(moderation.classifier().is_none());
    assert_eq!(
        moderation.require_provider().err().unwrap().to_string(),
        "Content moderation provider not configured. Bond a content-moderation provider first."
    );
    assert_eq!(
        moderation.require_classifier().err().unwrap().to_string(),
        "Content classifier not configured. Bond one with setClassifier() (e.g. @molecule/api-content-moderation-openai)."
    );
    let fixture = Arc::new(Reports::default());
    moderation.set_provider(fixture.clone()).unwrap();
    assert!(moderation.set_provider(fixture).is_err());
    assert!(moderation.has_provider());
    assert!(registry.validate_bonds().is_ok());
    assert!(!moderation.has_classifier());
    assert!(!other.has_provider());
    let provider = moderation.require_provider().unwrap();
    assert_eq!(provider.name(), "rust-report-fixture");
    assert_eq!(
        to_value(
            provider
                .check("rust-safe", &Options::default())
                .await
                .unwrap()
        )
        .unwrap(),
        json!({"flagged":false,"categories":[]})
    );
    let image = provider
        .check_image(b"rust-image", Some("image/png"), &Options::default())
        .await
        .unwrap();
    assert_eq!(image.reasoning.as_deref(), Some("rust-image-checked"));
    let report = provider
        .report(CreateReport {
            resource_type: "comment".to_owned(),
            resource_id: "rust-comment".to_owned(),
            reporter_id: "rust-reporter".to_owned(),
            reason: "rust-fixture".to_owned(),
        })
        .await
        .unwrap();
    let wire = to_value(&report).unwrap();
    assert_eq!(wire["resourceType"], "comment");
    assert_eq!(wire["status"], "pending");
    assert!(wire.get("resolvedBy").is_none());
    let resolution = Resolution {
        action: ResolutionAction::Dismiss,
        reason: None,
        resolved_by: "rust-reviewer".to_owned(),
    };
    assert_eq!(
        to_value(&resolution).unwrap(),
        json!({"action":"dismiss","resolvedBy":"rust-reviewer"})
    );
    provider
        .resolve_report(&report.id, resolution)
        .await
        .unwrap();
    let page = provider.reports(&ReportQuery::default()).await.unwrap();
    assert_eq!(page.total, 1);
    let wire = to_value(&page.data[0]).unwrap();
    assert_eq!(wire["status"], "dismissed");
    assert_eq!(wire["resolvedBy"], "rust-reviewer");
    assert_eq!(to_value(ReportQuery::default()).unwrap(), json!({}));
    assert_eq!(to_value(Config::default()).unwrap(), json!({}));
    assert_eq!(
        to_value(ImageOptions {
            mime_type: Some("image/png".to_owned()),
            moderation: Options::default(),
        })
        .unwrap(),
        json!({"mimeType":"image/png"})
    );
    assert_eq!(to_value(ModerationCategory::SelfHarm).unwrap(), "self-harm");
}
