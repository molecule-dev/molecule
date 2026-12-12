use std::{
    collections::BTreeMap,
    sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    },
};

use axum::{
    Json, Router,
    extract::{Path, Query, State},
    http::StatusCode,
    response::{IntoResponse, Response},
    routing::get,
};
use molecule_api::{
    bond::{Configure, Registry},
    drug_database::{
        DrugDatabaseError, DrugId, Severity, check_interactions, get_drug, get_ndcs, get_provider,
        has_provider, search_drug, set_provider,
    },
    http::HttpError,
};
use molecule_api_drug_database_rxnorm::{Config, RxNorm};
use serde_json::json;
use tokio::net::TcpListener;

#[tokio::test]
async fn rxnorm_normalizes_catalog_records_and_degrades_retired_interactions() {
    let calls = Arc::new(AtomicUsize::new(0));
    let api = Router::new()
        .route("/REST/drugs.json", get(search))
        .route("/REST/rxcui/{id}/{operation}", get(concept))
        .route("/REST/interaction/list.json", get(interactions))
        .with_state(calls.clone());
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let endpoint = format!("http://{}/REST/", listener.local_addr().unwrap());
    let task = tokio::spawn(async move { axum::serve(listener, api).await.unwrap() });
    let provider = Arc::new(
        RxNorm::new(Config {
            endpoint,
            ..Config::default()
        })
        .unwrap(),
    );
    let registry = Registry::default();
    registry.configure(Configure {
        strict: Some(true),
        ..Configure::default()
    });
    assert!(!has_provider(&registry));
    let missing = get_provider(&registry).err().unwrap();
    assert!(matches!(missing, DrugDatabaseError::MissingProvider { .. }));
    assert_eq!(
        missing.to_string(),
        "Drug-database provider not configured. Bond one first using bond('drug-database', provider)."
    );
    assert!(registry.validate_bonds().is_err());
    set_provider(&registry, provider.clone()).unwrap();
    assert!(set_provider(&registry, provider).is_err());
    assert!(has_provider(&registry));
    assert!(!has_provider(&Registry::default()));
    assert!(registry.validate_bonds().is_ok());
    assert!(search_drug(&registry, "  ").await.unwrap().is_empty());
    assert!(
        search_drug(&registry, "\u{feff} \u{a0}")
            .await
            .unwrap()
            .is_empty()
    );
    assert!(
        check_interactions(&registry, &[DrugId::from("12")])
            .await
            .unwrap()
            .is_empty()
    );
    assert!(matches!(
        get_drug(&registry, &DrugId::from("not-a-code")).await,
        Err(DrugDatabaseError::InvalidIdentifier)
    ));
    assert_eq!(calls.load(Ordering::SeqCst), 0);
    let result = search_drug(&registry, "rust term & compound")
        .await
        .unwrap();
    assert_eq!(result.len(), 2);
    assert_eq!(result[0].id, DrugId::from("12"));
    assert_eq!(result[0].generic_name.as_deref(), Some("Generic fixture"));
    assert!(result[0].brand_name.is_none());
    assert_eq!(result[1].brand_name.as_deref(), Some("Brand fixture"));
    assert_eq!(result[1].source, "rxnorm");
    let detail = get_drug(&registry, &DrugId::from("12"))
        .await
        .unwrap()
        .unwrap();
    assert_eq!(detail.matched.brand_name.as_deref(), Some("Brand fixture"));
    assert_eq!(detail.dosage_forms, ["Oral Tablet"]);
    assert_eq!(detail.ingredients.len(), 1);
    assert_eq!(detail.ingredients[0].id, Some(DrugId::from("34")));
    assert!(detail.ingredients[0].strength.is_none());
    assert_eq!(
        serde_json::to_value(&detail).unwrap(),
        json!({
            "id":"12", "name":"Generic fixture", "genericName":"Generic fixture",
            "brandName":"Brand fixture", "source":"rxnorm", "dosageForms":["Oral Tablet"],
            "ingredients":[{"id":"34","name":"Ingredient fixture","strength":null}]
        }),
    );
    let preferred = get_drug(&registry, &DrugId::from("13"))
        .await
        .unwrap()
        .unwrap();
    assert!(preferred.ingredients.is_empty());
    assert_eq!(
        preferred.matched.brand_name.as_deref(),
        Some("Unrelated brand")
    );
    assert!(
        get_drug(&registry, &DrugId::from("99"))
            .await
            .unwrap()
            .is_none()
    );
    assert!(matches!(
        get_drug(&registry, &DrugId::from("404")).await,
        Err(DrugDatabaseError::Http(HttpError::Rejected(404)))
    ));
    assert_eq!(
        get_ndcs(&registry, &DrugId::from("12")).await.unwrap(),
        ["00000000001"]
    );
    assert!(
        get_ndcs(&registry, &DrugId::from("13"))
            .await
            .unwrap()
            .is_empty()
    );
    let matched = check_interactions(&registry, &[DrugId::from("12"), DrugId::from("34")])
        .await
        .unwrap();
    assert_eq!(matched.len(), 2);
    assert_eq!(matched[0].severity, Severity::High);
    assert_eq!(
        matched[0].drug_ids,
        [DrugId::from("12"), DrugId::from("34")]
    );
    assert_eq!(matched[0].sources, ["Fixture catalog"]);
    assert_eq!(matched[1].severity, Severity::Low);
    assert_eq!(matched[1].drug_ids, matched[0].drug_ids);
    assert!(
        check_interactions(&registry, &[DrugId::from("12"), DrugId::from("99")])
            .await
            .unwrap()
            .is_empty()
    );
    for status in ["404", "410", "503"] {
        assert!(
            check_interactions(&registry, &[DrugId::from("12"), DrugId::from(status)])
                .await
                .unwrap()
                .is_empty()
        );
    }
    assert!(matches!(
        check_interactions(&registry, &[DrugId::from("12"), DrugId::from("500")]).await,
        Err(DrugDatabaseError::Http(HttpError::Rejected(500)))
    ));
    task.abort();
}

#[tokio::test]
#[ignore = "makes read-only requests to the public NLM RxNav service"]
async fn rxnorm_live_reads_a_public_catalog_and_reports_retired_interactions() {
    let registry = Registry::default();
    set_provider(&registry, Arc::new(RxNorm::new(Config::default()).unwrap())).unwrap();
    let matches = search_drug(&registry, "metformin").await.unwrap();
    assert!(!matches.is_empty());
    assert!(matches.iter().all(|drug| drug.source == "rxnorm"));
    let tablet = DrugId::from("860975");
    let record = get_drug(&registry, &tablet).await.unwrap().unwrap();
    assert!(
        record
            .matched
            .name
            .to_ascii_lowercase()
            .contains("metformin")
    );
    assert!(!record.dosage_forms.is_empty());
    assert!(!record.ingredients.is_empty());
    let codes = get_ndcs(&registry, &tablet).await.unwrap();
    assert!(!codes.is_empty());
    assert!(
        codes
            .iter()
            .all(|code| code.bytes().all(|byte| byte.is_ascii_digit()))
    );
    let reported = check_interactions(&registry, &[tablet, DrugId::from("1191")])
        .await
        .unwrap();
    assert!(reported.is_empty());
}

async fn search(
    State(calls): State<Arc<AtomicUsize>>,
    Query(query): Query<BTreeMap<String, String>>,
) -> Response {
    calls.fetch_add(1, Ordering::SeqCst);
    if query.get("name").map(String::as_str) != Some("rust term & compound") {
        return StatusCode::BAD_REQUEST.into_response();
    }
    Json(json!({"drugGroup":{"conceptGroup":[
        {"tty":"IN","conceptProperties":[{"rxcui":"12","name":"Generic fixture","tty":"IN"}]},
        {"tty":"MIN","conceptProperties":null},
        {"tty":"SBD","conceptProperties":[{"rxcui":"13","name":"Brand fixture","tty":"SBD"}]}
    ]}}))
    .into_response()
}

async fn concept(
    Path((id, operation)): Path<(String, String)>,
    Query(query): Query<BTreeMap<String, String>>,
) -> Response {
    match (id.as_str(), operation.as_str()) {
        ("12", "properties.json") => {
            Json(json!({"properties":{"rxcui":"12","name":"Generic fixture","tty":"SCD"}}))
                .into_response()
        }
        ("13", "properties.json") => {
            Json(json!({"properties":{"rxcui":"13","name":"Unrelated brand","tty":"BN"}}))
                .into_response()
        }
        ("99", "properties.json") => Json(json!({"properties":null})).into_response(),
        ("12", "related.json")
            if query.get("tty").map(String::as_str) == Some("IN SBD SCD DF BN") =>
        {
            Json(json!({"relatedGroup":{"conceptGroup":[
                {"tty":"DF","conceptProperties":[{"name":"Oral Tablet"}]},
                {"tty":"PIN","conceptProperties":null},
                {"tty":"IN","conceptProperties":[{"rxcui":"34","name":"Ingredient fixture"}]},
                {"tty":"BN","conceptProperties":[{"name":"Brand fixture"}]}
            ]}}))
            .into_response()
        }
        ("12", "ndcs.json") => {
            Json(json!({"ndcGroup":{"ndcList":{"ndc":["00000000001","",null,12,{"code":"rust-unexpected"}]}}})).into_response()
        }
        ("13", "ndcs.json") => Json(json!({"ndcGroup":{"ndcList":{"ndc":null}}})).into_response(),
        ("13", "related.json") => StatusCode::SERVICE_UNAVAILABLE.into_response(),
        _ => StatusCode::NOT_FOUND.into_response(),
    }
}

async fn interactions(Query(query): Query<BTreeMap<String, String>>) -> Response {
    match query.get("rxcuis").map(String::as_str) {
        Some("12 34") => Json(json!({"fullInteractionTypeGroup":[{
            "sourceName":"Fixture catalog","fullInteractionType":[{
                "minConcept":[{"rxcui":"12"},{"rxcui":"34"}],
                "interactionPair":[
                    {"severity":"\u{feff} Severe \u{a0}","description":"Fixture report","interactionConcept":[
                        {"minConceptItem":{"rxcui":"12"}},{"minConceptItem":{"rxcui":"34"}}
                    ]},
                    {"severity":"minor","interactionConcept":null}
                ]
            }, {"minConcept":null, "interactionPair":null}]
        }, {"fullInteractionType":null}]}))
        .into_response(),
        Some("12 99") => Json(json!({"fullInteractionTypeGroup":null})).into_response(),
        Some("12 404") => StatusCode::NOT_FOUND.into_response(),
        Some("12 410") => StatusCode::GONE.into_response(),
        Some("12 503") => StatusCode::SERVICE_UNAVAILABLE.into_response(),
        _ => StatusCode::INTERNAL_SERVER_ERROR.into_response(),
    }
}
