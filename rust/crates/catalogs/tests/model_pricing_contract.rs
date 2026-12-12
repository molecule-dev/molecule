use chrono::{DateTime, Utc};
use molecule_api_catalogs::models::{Model, TokenRates, all, get, selectable_successor};
use serde::Deserialize;

#[derive(Deserialize)]
struct Fixture {
    model: Model,
    pricing: Vec<Case>,
    successors: Vec<Successor>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Case {
    time: String,
    region: String,
    prompt_tokens: u64,
    rates: TokenRates,
    multiplier: f64,
    projection: Model,
}

#[derive(Deserialize)]
struct Successor {
    id: String,
    replacement: Option<String>,
}

#[test]
fn catalog_pricing_windows_and_successors_match_typescript() {
    let fixture: Fixture =
        serde_json::from_str(include_str!("../data/ai-pricing-contract.json")).unwrap();
    assert_eq!(fixture.successors.len(), all().len());
    for successor in fixture.successors {
        assert!(get(&successor.id).is_some());
        assert_eq!(
            selectable_successor(&successor.id),
            successor.replacement.as_deref()
        );
    }
    assert!(selectable_successor("rust-unknown-model").is_none());
    for case in fixture.pricing {
        let at = DateTime::parse_from_rfc3339(&case.time)
            .unwrap()
            .with_timezone(&Utc);
        assert_eq!(
            fixture
                .model
                .token_rates(Some(&case.region), at, Some(case.prompt_tokens)),
            case.rates
        );
        assert_eq!(
            fixture.model.multiplier(at, Some(&case.region)),
            case.multiplier
        );
        assert_eq!(
            serde_json::to_value(fixture.model.effective_at(at)).unwrap(),
            serde_json::to_value(case.projection).unwrap()
        );
    }
}
