use std::{
    sync::{Arc, Mutex},
    time::Duration,
};

use axum::{
    Json, Router,
    extract::State,
    routing::{get, post},
};
use molecule_api::{
    ai_translation::{LanguageType, TagHandling, Text, TranslateParams, Translator},
    http::HttpError,
};
use molecule_api_ai_translation_madlad::bergamot::{
    Bergamot, decode_entities, escape_html, find_protected, language_code, unmask_html,
};
use serde_json::{Value, json};
use tokio::net::TcpListener;

#[tokio::test]
async fn bergamot_routes_via_english_and_recovers_protected_literals_from_markup() {
    let (provider, calls) = fixture().await;
    let text = "Status {state} & patio";
    let mut request = TranslateParams::new(Text::One(text.into()), "pt_BR");
    request.source_lang = Some("DE-de".into());
    request.protect = vec!["{state}".into()];
    let result = provider.translate(&request).await.unwrap();
    assert_eq!(result.translations[0].text, "Estado {state} & pátio");
    assert_eq!(result.translations[0].detected_source_lang, "de");
    assert_eq!(
        provider.usage().await.unwrap().character_count,
        text.encode_utf16().count() as u64
    );
    let source = provider.supported_languages(None).await.unwrap();
    assert_eq!(
        source
            .into_iter()
            .map(|item| item.language)
            .collect::<Vec<_>>(),
        ["de", "en", "fr"]
    );
    let target = provider
        .supported_languages(Some(LanguageType::Target))
        .await
        .unwrap();
    assert_eq!(
        target
            .into_iter()
            .map(|item| item.language)
            .collect::<Vec<_>>(),
        ["en", "pt"]
    );
    let calls = calls.lock().unwrap();
    assert_eq!(calls.len(), 3);
    assert_eq!(calls[0], "models");
    assert_eq!(
        calls[1]["route"],
        json!([{"from":"de","to":"en"},{"from":"en","to":"pt"}])
    );
    assert_eq!(calls[1]["texts"], json!(["Status ⟦0⟧ & patio"]));
    assert_eq!(calls[1]["html"], false);
    assert_eq!(
        calls[2]["texts"],
        json!(["Status <x id=\"0\"></x> &amp; patio"])
    );
    assert_eq!(calls[2]["html"], true);
}

#[tokio::test]
async fn bergamot_preserves_caller_markup_and_refuses_missing_models() {
    let (provider, calls) = fixture().await;
    let mut direct = TranslateParams::new(Text::One("<p>Hello {person}</p>".into()), "FR-fr");
    direct.protect = vec!["{person}".into()];
    direct.source_lang = Some("de".into());
    direct.tag_handling = Some(TagHandling::Html);
    assert_eq!(
        provider.translate(&direct).await.unwrap().translations[0].text,
        "<p>Bonjour {person}</p>"
    );
    let same = TranslateParams::new(Text::One("unchanged".into()), "en-US");
    assert_eq!(
        provider.translate(&same).await.unwrap().translations[0].text,
        "unchanged"
    );
    let missing = TranslateParams::new(Text::One("unrated".into()), "zh_Hant_TW");
    assert_eq!(
        provider.translate(&missing).await.unwrap_err(),
        HttpError::InvalidRequest
    );
    assert_eq!(language_code("zh_Hant_TW"), "zh-Hant");
    assert_eq!(language_code("zh-CN"), "zh-Hans");
    assert_eq!(language_code("iw-IL"), "he");

    let calls = calls.lock().unwrap();
    assert_eq!(calls.len(), 2);
    assert_eq!(calls[1]["route"], json!([{"from":"de","to":"fr"}]));
    assert_eq!(calls[1]["texts"], json!(["<p>Hello <x id=\"0\"></x></p>"]));
}

#[tokio::test]
async fn bergamot_rebuilds_html_spacing_decodes_all_entities_and_retries_only_dropped_texts() {
    assert_eq!(escape_html("a < b & c > d"), "a &lt; b &amp; c &gt; d");
    assert_eq!(
        decode_entities("&AMP;&lt;&gt;&quot;&apos;&nbsp;&#39;&#x27;&#x1F600;&amp;lt;"),
        "&<>\"'\u{00a0}''\u{1f600}&lt;"
    );

    let spans = find_protected("You have {count} items", &["{count}".into()]).unwrap();
    assert_eq!(spans.len(), 1);
    assert!(spans[0].space_before && spans[0].space_after);
    assert_eq!(
        unmask_html(
            "  Du hast  <x id=\"0\"></x>Artikel  ",
            &spans,
            "You have {count} items",
            false
        ),
        "Du hast {count} Artikel"
    );
    assert_eq!(
        unmask_html(
            "Hallo <x id=\"0\"></x>.",
            &spans,
            "You have {count} items",
            false
        ),
        "Hallo {count}."
    );
    assert_eq!(
        unmask_html(
            "あなたは <x id=\"0\"></x> 個持っています",
            &spans,
            "You have {count} items",
            false
        ),
        "あなたは{count}個持っています"
    );
    assert_eq!(
        unmask_html(
            "  Hallo <x id=\"0\"></x> Artikel ",
            &spans,
            " Hello {count} items ",
            false
        ),
        "  Hallo {count} Artikel "
    );
    assert_eq!(
        unmask_html(
            "  Hallo <x id=\"0\"></x> Artikel ",
            &spans,
            "Hello {count} items",
            false
        ),
        "Hallo {count} Artikel"
    );

    // Language aliases & Chinese script normalization
    assert_eq!(language_code("no-NO"), "nb");
    assert_eq!(language_code("in-ID"), "id");
    assert_eq!(language_code("tl-PH"), "fil");
    assert_eq!(language_code("zh-HK"), "zh-Hant");
    assert_eq!(language_code("zh-MO"), "zh-Hant");
    assert_eq!(language_code("zh-SG"), "zh-Hans");
    assert_eq!(language_code("zh"), "zh-Hans");

    // Multi-text batch: only the text that lost its token should be retried in HTML mode,
    // and spacing + numeric/named entities should be reconstructed cleanly.
    let seen = Arc::new(Mutex::new(Vec::<Value>::new()));
    let router = Router::new()
        .route(
            "/models",
            get(|| async { Json(json!({"pairs":[{"from":"en","to":"de"}]})) }),
        )
        .route(
            "/translate",
            post(
                |State(seen): State<Arc<Mutex<Vec<Value>>>>, Json(body): Json<Value>| async move {
                    let translations = if body["html"] == false {
                        vec![
                            "Hallo ⟦0⟧".to_owned(),
                            "Du hast Artikel".to_owned(), // dropped ⟦0⟧
                        ]
                    } else {
                        vec!["Du hast  <x id=\"0\"></x>Artikel&nbsp;&#x26;&amp;lt;".to_owned()]
                    };
                    seen.lock().unwrap().push(body);
                    Json(json!({"translations": translations}))
                },
            ),
        )
        .with_state(seen.clone());
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let endpoint = format!("http://{}", listener.local_addr().unwrap());
    tokio::spawn(async move {
        axum::serve(listener, router).await.unwrap();
    });
    let provider = Bergamot::new(&endpoint, Duration::from_secs(2)).unwrap();
    let mut request = TranslateParams::new(
        Text::Many(vec![
            "Hello {user}".into(),
            "You have {count} items & <".into(),
        ]),
        "de",
    );
    request.protect = vec!["{user}".into(), "{count}".into()];
    let result = provider.translate(&request).await.unwrap();
    assert_eq!(result.translations[0].text, "Hallo {user}");
    assert_eq!(
        result.translations[1].text,
        "Du hast {count} Artikel\u{00a0}&&lt;"
    );

    let calls = seen.lock().unwrap();
    assert_eq!(calls.len(), 2);
    assert_eq!(calls[0]["html"], false);
    assert_eq!(calls[0]["texts"].as_array().unwrap().len(), 2);
    assert_eq!(calls[1]["html"], true);
    assert_eq!(
        calls[1]["texts"],
        json!(["You have <x id=\"0\"></x> items &amp; &lt;"])
    );
}

async fn fixture() -> (Bergamot, Arc<Mutex<Vec<Value>>>) {
    let seen = Arc::new(Mutex::new(Vec::new()));
    let router=Router::new()
        .route("/models",get(|State(seen):State<Arc<Mutex<Vec<Value>>>>|async move{
            seen.lock().unwrap().push(json!("models"));
            Json(json!({"pairs":[
                {"from":"de","to":"en"},{"from":"en","to":"pt"},{"from":"fr","to":"en"},{"from":"de","to":"fr"}
            ]}))
        }))
        .route("/translate",post(|State(seen):State<Arc<Mutex<Vec<Value>>>>,Json(body):Json<Value>|async move{
            let text=if body["html"]!=true {
                "Estado omitido"
            } else if body["route"][0]["to"]=="fr" {
                "<p>Bonjour <x id=\"0\"></x></p>"
            } else {
                "Estado <x id=\"0\"></x> &amp; pátio"
            };
            seen.lock().unwrap().push(body);
            Json(json!({"translations":[text]}))
        }))
        .with_state(seen.clone());
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let endpoint = format!("http://{}", listener.local_addr().unwrap());
    tokio::spawn(async move {
        axum::serve(listener, router).await.unwrap();
    });
    (
        Bergamot::new(&endpoint, Duration::from_secs(2)).unwrap(),
        seen,
    )
}
