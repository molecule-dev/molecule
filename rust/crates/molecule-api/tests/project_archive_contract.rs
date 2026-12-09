use std::{error::Error as _, sync::Arc};

use async_trait::async_trait;
use molecule_api::{
    bond::{Configure, Registry},
    project_archive::{
        ArchiveInput, ArchiveProvider, ArchiveResult, CaptureInput, EXTERNAL_STATE, Error,
        ExternalCapture, ExternalRestore, ExternalStateProvider, PROJECT_ARCHIVE, RestoreInput,
        RestoreResult, Status, expect_provider, external, external_providers,
        get_external_provider, get_provider, has_external_providers, has_provider,
        require_provider, set_external_provider, set_provider,
    },
};

struct Archive;

#[async_trait]
impl ArchiveProvider for Archive {
    async fn archive(&self, _: ArchiveInput) -> Result<ArchiveResult, Error> {
        Err(Error::Unavailable)
    }

    async fn restore(&self, _: RestoreInput) -> Result<RestoreResult, Error> {
        Err(Error::Unavailable)
    }

    async fn status(&self, _: &str) -> Result<Option<Status>, Error> {
        Ok(None)
    }

    async fn remove(&self, _: &str) -> Result<(), Error> {
        Ok(())
    }
}

struct External(&'static str);

#[async_trait]
impl ExternalStateProvider for External {
    fn kind(&self) -> &str {
        self.0
    }

    async fn capture(&self, _: CaptureInput<'_>) -> Result<ExternalCapture, Error> {
        Ok(ExternalCapture::default())
    }

    async fn restore(&self, _: ExternalRestore<'_>) -> Result<(), Error> {
        Ok(())
    }
}

#[test]
fn archive_bond_reports_missing_provider_and_preserves_application_scope() {
    let registry = Registry::default();
    let separate = Registry::default();
    expect_provider(&registry);
    assert!(!has_provider(&registry));
    assert!(get_provider(&registry).is_none());
    assert_eq!(
        registry.validate_bonds().unwrap_err().missing,
        ["project-archive"]
    );
    let missing = require_provider(&registry)
        .err()
        .expect("unwired archive provider");
    assert_eq!(
        missing.to_string(),
        "ProjectArchive provider not configured. Bond a project-archive provider first."
    );
    assert!(missing.source().is_some());

    let original: Arc<dyn ArchiveProvider> = Arc::new(Archive);
    registry.bond(PROJECT_ARCHIVE, original.clone());
    assert!(registry.validate_bonds().is_ok());
    assert!(has_provider(&registry));
    assert!(Arc::ptr_eq(&get_provider(&registry).unwrap(), &original));
    assert!(Arc::ptr_eq(
        &require_provider(&registry).unwrap(),
        &original
    ));
    assert!(get_provider(&separate).is_none());
    assert!(separate.validate_bonds().is_ok());

    let replacement: Arc<dyn ArchiveProvider> = Arc::new(Archive);
    set_provider(&registry, replacement.clone()).unwrap();
    assert!(Arc::ptr_eq(
        &require_provider(&registry).unwrap(),
        &replacement
    ));
}

#[test]
fn external_state_is_optional_named_ordered_and_resolved_by_its_own_kind() {
    let registry = Registry::default();
    assert!(registry.validate_bonds().is_ok());
    assert!(!has_external_providers(&registry));
    assert!(get_external_provider(&registry, "sqlite").is_none());
    let sqlite: Arc<dyn ExternalStateProvider> = Arc::new(External("sqlite"));
    set_external_provider(&registry, sqlite.clone()).unwrap();
    set_external_provider(&registry, Arc::new(External("object-storage"))).unwrap();
    assert!(has_external_providers(&registry));
    assert!(registry.validate_bonds().is_ok());
    assert!(registry.get(EXTERNAL_STATE).is_none());
    assert!(Arc::ptr_eq(
        &get_external_provider(&registry, "sqlite").unwrap(),
        &sqlite
    ));
    assert!(external(&registry, "missing-kind").is_err());
    assert_eq!(
        external_providers(&registry)
            .into_iter()
            .map(|(kind, _)| kind)
            .collect::<Vec<_>>(),
        ["sqlite", "object-storage"]
    );

    registry.configure(Configure {
        strict: Some(true),
        ..Configure::default()
    });
    let error = set_external_provider(&registry, Arc::new(External("sqlite"))).unwrap_err();
    assert_eq!(error.name.as_deref(), Some("sqlite"));
    assert!(Arc::ptr_eq(
        &external(&registry, "sqlite").unwrap(),
        &sqlite
    ));
}
