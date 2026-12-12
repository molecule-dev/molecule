use std::sync::Arc;

use async_trait::async_trait;
use molecule_api::{
    ai_decisions::{
        AI_DECISIONS, DecisionError, DecisionsClient, DecisionsProvider, Input, Outcome,
    },
    bond::{Configure, Registry},
    i18n::{I18N, TranslateOptions, Translator, Values},
};
use serde_json::json;

struct Decisions(&'static str);

#[async_trait]
impl DecisionsProvider for Decisions {
    fn name(&self) -> &str {
        self.0
    }

    async fn decide(&self, _input: Input) -> Result<Outcome, DecisionError> {
        Err(DecisionError::InvalidAnswer)
    }
}

struct Translations;

impl Translator for Translations {
    fn translate(&self, key: &str, _: Option<&Values>, _: TranslateOptions<'_>) -> String {
        format!("rust-{key}")
    }
}

#[test]
fn decisions_core_resolves_default_and_named_providers_and_localizes_missing_configuration() {
    let registry = Registry::default();
    let client = DecisionsClient::new(&registry);
    assert!(!client.has_provider(None));
    assert!(registry.validate_bonds().is_err());
    assert!(
        client
            .require_provider()
            .err()
            .unwrap()
            .to_string()
            .contains("ai-decisions provider")
    );
    registry.bond(I18N, Arc::new(Translations));
    assert_eq!(
        client.require_provider().err().unwrap().to_string(),
        "rust-ai-decisions.error.noProvider"
    );

    let first: Arc<dyn DecisionsProvider> = Arc::new(Decisions("laya"));
    let second: Arc<dyn DecisionsProvider> = Arc::new(Decisions("jev"));
    registry.bond_named(AI_DECISIONS, "laya", first.clone());
    assert!(client.has_provider(None));
    assert!(Arc::ptr_eq(&client.provider().unwrap(), &first));
    registry.bond_named(AI_DECISIONS, "jev", second.clone());
    assert!(!client.has_provider(None));
    assert!(client.provider().is_none());

    registry.reset();
    client.set_named_provider("laya", first.clone()).unwrap();
    client.set_named_provider("jev", second.clone()).unwrap();
    assert!(registry.validate_bonds().is_ok());
    assert!(Arc::ptr_eq(&client.require_provider().unwrap(), &first));
    assert!(client.has_provider(Some("jev")));
    assert!(Arc::ptr_eq(
        &client.provider_by_name("jev").unwrap(),
        &second
    ));
    assert!(client.provider_by_name("unknown").is_none());
    assert_eq!(
        client.named_providers().into_keys().collect::<Vec<_>>(),
        ["laya", "jev"]
    );
    client.set_provider(second.clone()).unwrap();
    assert!(Arc::ptr_eq(&client.provider().unwrap(), &second));

    registry.configure(Configure {
        strict: Some(true),
        ..Configure::default()
    });
    assert!(client.set_named_provider("jev", first).is_err());
    assert!(client.set_provider(Arc::new(Decisions("other"))).is_err());
    assert!(Arc::ptr_eq(&client.provider().unwrap(), &second));
    let separate = Registry::default();
    assert!(!DecisionsClient::new(&separate).has_provider(None));
}

#[test]
fn decisions_core_preserves_public_question_and_answer_shapes() {
    let request = json!({
        "state": [{"source":"rust-fixture"}],
        "questions": {
            "team": {"type":"choice","instructions":"Assign the ticket","criteria":{"billing":"Invoice","tech":"Outage"}},
            "urgency":{"type":"score","instructions":"Rate urgency","criteria":["Low","High"]},
            "refunded":{"type":"yesNo","instructions":"Needs a refund","criteria":{"yes":"Explicit request"}},
            "closed":{"type":"yesNo","instructions":"Already closed"}
        },
        "images":[{"mimeType":"image/png","data":"aGVsbG8="}],
        "model":"rust-model",
        "minConfidence":0.8
    });
    let input: Input = serde_json::from_value(request.clone()).unwrap();
    assert_eq!(serde_json::to_value(input).unwrap(), request);
    let response = json!({
        "answers": {
            "team":{"type":"choice","choice":"billing","probabilities":{"billing":0.75,"tech":0.25},"confidence":0.75,"lowConfidence":true},
            "urgency":{"type":"score","score":0.875,"level":1,"probabilities":[0.125,0.875],"confidence":0.875,"lowConfidence":false},
            "refunded":{"type":"yesNo","probability":0.5,"answer":true,"confidence":0.5,"lowConfidence":true}
        },
        "model":"rust-model",
        "usage":{"inputTokens":20,"outputTokens":8}
    });
    let outcome: Outcome = serde_json::from_value(response.clone()).unwrap();
    assert_eq!(serde_json::to_value(outcome).unwrap(), response);
}
