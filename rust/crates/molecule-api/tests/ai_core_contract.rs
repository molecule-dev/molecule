use std::sync::Arc;

use futures_util::stream;
use molecule_api::{
    ai::{
        AI, AiClient, AiProvider, Chat, ChatStream, ImageInputSize, ImageInputTokenEstimate,
        ProviderError, estimate_image_input_tokens,
    },
    bond::{Configure, Registry},
    i18n::{I18N, TranslateOptions, Translator, Values},
};
use serde_json::{json, to_value};

struct Model(&'static str);

impl AiProvider for Model {
    fn name(&self) -> &str {
        self.0
    }

    fn chat(&self, _: Chat) -> ChatStream<'_> {
        Box::pin(stream::empty())
    }
}

struct Estimate(f64);

impl AiProvider for Estimate {
    fn name(&self) -> &str {
        "rust-metered"
    }

    fn chat(&self, _: Chat) -> ChatStream<'_> {
        Box::pin(stream::empty())
    }

    fn estimate_image_input_tokens(&self, image: ImageInputSize<'_>) -> ImageInputTokenEstimate {
        assert_eq!(image.model, "rust-vision");
        assert_eq!(image.media_type, "image/png");
        ImageInputTokenEstimate::upper_bound(self.0)
    }
}

struct Translations;

impl Translator for Translations {
    fn translate(&self, key: &str, _: Option<&Values>, _: TranslateOptions<'_>) -> String {
        format!("rust-{key}")
    }
}

#[test]
fn ai_core_distinguishes_missing_and_ambiguous_defaults_in_each_application() {
    let registry = Registry::default();
    let client = AiClient::new(&registry);
    let other = Registry::default();
    let other_client = AiClient::new(&other);
    assert_eq!(
        client.require_provider().err().unwrap(),
        ProviderError::Missing("AI provider not configured. Bond an AI provider first.".to_owned())
    );
    assert_eq!(registry.validate_bonds().unwrap_err().missing, ["ai"]);

    registry.bond_named(AI, "rust-direct", Arc::new(Model("rust-direct")));
    assert_eq!(client.require_provider().unwrap().name(), "rust-direct");
    assert!(client.has_provider(Some("")));
    assert_eq!(registry.validate_bonds().unwrap_err().named_only, ["ai"]);

    registry.reset();
    client
        .set_named_provider("rust-b", Arc::new(Model("rust-b")))
        .unwrap();
    assert!(registry.validate_bonds().is_ok());
    assert_eq!(client.require_provider().unwrap().name(), "rust-b");
    client
        .set_named_provider("rust-a", Arc::new(Model("rust-a")))
        .unwrap();
    assert!(client.provider().is_none());
    assert_eq!(
        client.require_provider().err().unwrap(),
        ProviderError::Ambiguous(
            "Multiple named AI providers are bonded and no default was set. Use getProviderByName(name) to select one."
                .to_owned()
        )
    );
    assert_eq!(client.provider_by_name("rust-a").unwrap().name(), "rust-a");
    assert!(client.has_provider(Some("rust-b")));
    assert!(!client.has_provider(Some("rust-unknown")));
    assert_eq!(
        client.named_providers().into_keys().collect::<Vec<_>>(),
        ["rust-b", "rust-a"]
    );
    assert!(!other_client.has_provider(None));

    registry.bond(I18N, Arc::new(Translations));
    other.bond(I18N, Arc::new(Translations));
    assert_eq!(
        client.require_provider().err().unwrap(),
        ProviderError::Ambiguous("rust-ai.error.ambiguousProvider".to_owned())
    );
    assert_eq!(
        other_client.require_provider().err().unwrap(),
        ProviderError::Missing("rust-ai.error.noProvider".to_owned())
    );

    client
        .set_provider(Arc::new(Model("rust-explicit")))
        .unwrap();
    assert_eq!(client.require_provider().unwrap().name(), "rust-explicit");
    registry.configure(Configure {
        strict: Some(true),
        ..Configure::default()
    });
    assert!(
        client
            .set_named_provider("rust-a", Arc::new(Model("rust-rejected")))
            .is_err()
    );
    assert!(
        client
            .set_provider(Arc::new(Model("rust-rejected")))
            .is_err()
    );
    assert_eq!(client.provider_by_name("rust-a").unwrap().name(), "rust-a");
    assert_eq!(client.require_provider().unwrap().name(), "rust-explicit");
}

#[test]
fn ai_core_accepts_only_finite_nonnegative_image_token_ceilings() {
    let image = ImageInputSize {
        model: "rust-vision",
        media_type: "image/png",
    };
    assert_eq!(
        to_value(image).unwrap(),
        json!({"model":"rust-vision","mediaType":"image/png"})
    );
    let unknown = json!({"known": false});
    assert_eq!(
        to_value(estimate_image_input_tokens(None, image)).unwrap(),
        unknown
    );
    assert_eq!(
        to_value(estimate_image_input_tokens(
            Some(&Model("rust-legacy")),
            image
        ))
        .unwrap(),
        unknown
    );
    for invalid in [f64::NAN, f64::INFINITY, f64::NEG_INFINITY, -1.0] {
        assert_eq!(
            to_value(estimate_image_input_tokens(Some(&Estimate(invalid)), image)).unwrap(),
            unknown
        );
    }
    for tokens in [0.0, 2.5, 1024.0] {
        let estimate = estimate_image_input_tokens(Some(&Estimate(tokens)), image);
        assert_eq!(estimate.upper_bound_tokens(), Some(tokens));
        assert_eq!(
            to_value(estimate).unwrap(),
            json!({"known": true, "upperBoundTokens": tokens})
        );
    }
}
