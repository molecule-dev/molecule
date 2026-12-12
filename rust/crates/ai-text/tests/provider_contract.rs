use std::sync::Arc;

use molecule_api::{
    bond::{Configure, Registry},
    i18n::{I18N, TranslateOptions, Translator, Values},
};
use molecule_api_ai_text::{
    TextError,
    classification::{self, CLASSIFICATION, ClassificationConfig, Classifier},
    summarization::{self, SUMMARIZATION, SummarizationConfig, Summarizer},
};
use serde_json::json;

struct Localized;

impl Translator for Localized {
    fn translate(&self, key: &str, _: Option<&Values>, _: TranslateOptions<'_>) -> String {
        format!("rust-{key}")
    }
}

#[test]
fn classification_core_exposes_ordered_named_and_singleton_registration() {
    let registry = Arc::new(Registry::default());
    let providers = classification::providers(&registry);
    assert_eq!(
        registry.validate_bonds().unwrap_err().missing,
        ["ai-classification"]
    );
    assert!(providers.provider().is_none());
    assert_eq!(
        providers.require_provider().err().unwrap().to_string(),
        "AI classification provider not configured. Bond an ai-classification provider first."
    );
    registry.bond(I18N, Arc::new(Localized));
    assert_eq!(
        providers.require_provider().err().unwrap(),
        TextError::ProviderNotConfigured("rust-ai-classification.error.noProvider".into())
    );
    let raw: Arc<dyn Classifier> = Arc::new(classification::Llm::new(&registry));
    registry.bond_named(CLASSIFICATION, "rust-raw", raw.clone());
    assert!(providers.has_provider(None));
    assert!(Arc::ptr_eq(&providers.require_provider().unwrap(), &raw));
    let additional: Arc<dyn Classifier> = Arc::new(classification::Llm::new(&registry));
    registry.bond_named(CLASSIFICATION, "rust-another", additional.clone());
    assert!(!providers.has_provider(None));
    assert!(providers.has_provider(Some("rust-raw")));
    assert!(providers.provider_by_name("rust-unknown").is_none());
    let explicit: Arc<dyn Classifier> = Arc::new(classification::Llm::new(&registry));
    providers
        .set_named_provider("rust-first-default", explicit.clone())
        .unwrap();
    assert!(registry.validate_bonds().is_ok());
    assert!(Arc::ptr_eq(
        &providers.require_provider().unwrap(),
        &explicit
    ));
    assert_eq!(
        providers
            .named_providers()
            .iter()
            .map(|(name, _)| name.as_str())
            .collect::<Vec<_>>(),
        ["rust-raw", "rust-another", "rust-first-default"]
    );
    registry.configure(Configure {
        strict: Some(true),
        ..Configure::default()
    });
    assert_eq!(
        providers
            .set_named_provider("rust-first-default", raw.clone())
            .unwrap_err()
            .category,
        "ai-classification"
    );
    assert_eq!(
        providers.set_provider(raw).unwrap_err().category,
        "ai-classification"
    );
    assert!(Arc::ptr_eq(
        &providers.provider_by_name("rust-first-default").unwrap(),
        &explicit
    ));
    let configuration: ClassificationConfig =
        serde_json::from_value(json!({"providerOption":"rust-fixture"})).unwrap();
    assert_eq!(configuration["providerOption"], "rust-fixture");
}

#[test]
fn summarization_core_preserves_explicit_defaults_and_localized_provider_errors() {
    let registry = Arc::new(Registry::default());
    let providers = summarization::providers(&registry);
    assert_eq!(
        registry.validate_bonds().unwrap_err().missing,
        ["ai-summarization"]
    );
    assert_eq!(
        providers.require_provider().err().unwrap().to_string(),
        "AI summarization provider not configured. Bond an AI summarization provider first."
    );
    registry.bond(I18N, Arc::new(Localized));
    assert_eq!(
        providers.require_provider().err().unwrap(),
        TextError::ProviderNotConfigured("rust-ai-summarization.error.noProvider".into())
    );

    let first: Arc<dyn Summarizer> =
        Arc::new(summarization::Llm::new(&registry, Default::default()));
    let second: Arc<dyn Summarizer> =
        Arc::new(summarization::Llm::new(&registry, Default::default()));
    providers.set_provider(first.clone()).unwrap();
    providers
        .set_named_provider("rust-secondary", second.clone())
        .unwrap();
    assert!(registry.validate_bonds().is_ok());
    assert!(Arc::ptr_eq(&providers.require_provider().unwrap(), &first));
    assert!(Arc::ptr_eq(
        &providers.provider_by_name("rust-secondary").unwrap(),
        &second
    ));
    assert!(providers.has_provider(Some("rust-secondary")));
    registry.reset();
    registry.bond_named(SUMMARIZATION, "rust-direct", second.clone());
    assert!(Arc::ptr_eq(&providers.require_provider().unwrap(), &second));
    registry.bond_named(SUMMARIZATION, "rust-another", first);
    assert!(providers.provider().is_none());
    assert_eq!(
        providers
            .named_providers()
            .iter()
            .map(|(name, _)| name.as_str())
            .collect::<Vec<_>>(),
        ["rust-direct", "rust-another"]
    );
    let configuration: SummarizationConfig =
        serde_json::from_value(json!({"maxTokens":64})).unwrap();
    assert_eq!(configuration["maxTokens"], 64);
}
