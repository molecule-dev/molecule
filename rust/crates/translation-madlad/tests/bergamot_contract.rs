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

#[tokio::test]
async fn bergamot_registry_catalog_caching_hash_verification_and_targeting_contract() {
    use std::{
        collections::HashMap,
        sync::atomic::{AtomicBool, AtomicUsize, Ordering},
    };

    use axum::{extract::Path as AxumPath, http::StatusCode, response::IntoResponse};
    use molecule_api_ai_translation_madlad::bergamot::{
        BergamotConfig, BergamotEngine, BergamotError, BergamotRequest, ModelAttachment,
        ModelRecord, ModelStore, ModelStoreOptions, available_pairs, create_provider,
        download_verified, matches_server, select_model_set, sha256_hex, to_bergamot_language,
    };

    // 1. Pure targeting, version selection, separate-vocab, and SHA-256 contract.
    assert_eq!(
        sha256_hex(b"hello"),
        "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824"
    );
    assert_eq!(to_bergamot_language("zh_TW"), "zh-Hant");
    assert!(matches_server(None));
    assert!(matches_server(Some("")));
    assert!(matches_server(Some(
        "env.appinfo.OS != 'Android' || env.channel != 'release'"
    )));
    assert!(!matches_server(Some("env.appinfo.OS == 'Android'")));
    assert!(!matches_server(Some(
        "env.channel == 'default' || env.channel == 'nightly'"
    )));
    assert!(!matches_server(Some("someUnknownRule()")));

    let mk_record = |from: &str, to: &str, role: &str, ver: &str, filter: Option<&str>| {
        let name = format!("{role}.{from}{to}.{ver}");
        ModelRecord {
            name: name.clone(),
            from_lang: from.to_owned(),
            to_lang: to.to_owned(),
            version: ver.to_owned(),
            file_type: role.to_owned(),
            filter_expression: filter.map(str::to_owned),
            attachment: ModelAttachment {
                hash: sha256_hex(name.as_bytes()),
                size: name.len() as u64,
                location: format!("files/{name}"),
            },
        }
    };
    let mk_pair = |from: &str, to: &str, ver: &str, filter: Option<&str>| {
        ["model", "lex", "vocab"]
            .into_iter()
            .map(|role| mk_record(from, to, role, ver, filter))
            .collect::<Vec<_>>()
    };

    let mut records = Vec::new();
    records.extend(mk_pair("en", "de", "1.0", None));
    records.extend(mk_pair("en", "de", "2.1", None));
    records.extend(mk_pair("en", "de", "2.2", Some("env.channel == 'nightly'")));
    records.extend(mk_pair("en", "de", "3.0", None)); // exceeds MAX_MODEL_MAJOR_VERSION
    records.extend(mk_pair("en", "de", "2.3a1", None)); // pre-release
    records.push(mk_record("en", "de", "model", "2.9", None)); // incomplete
    records.extend(mk_pair("fr", "en", "1.0", None));
    for role in ["model", "lex", "srcvocab", "trgvocab"] {
        records.push(mk_record("en", "ja", role, "2.3", None));
    }

    let chosen = select_model_set(&records, "en", "de").unwrap();
    assert_eq!(chosen.version, "2.1");
    assert!(chosen.files.values().all(|r| r.version == "2.1"));
    assert!(select_model_set(&records, "en", "fr").is_none());

    let ja = select_model_set(&records, "en", "ja").unwrap();
    assert!(ja.files.contains_key("srcvocab") && ja.files.contains_key("trgvocab"));
    let pairs = available_pairs(&records);
    assert!(pairs.contains(&("en".into(), "de".into())));
    assert!(pairs.contains(&("fr".into(), "en".into())));
    assert!(pairs.contains(&("en".into(), "ja".into())));

    // 2. HTTP stub Remote Settings server: caching, stale fallback on 503, and hash mismatch refusal.
    #[derive(Clone)]
    struct StubCatalogState {
        records: Arc<Vec<ModelRecord>>,
        files: Arc<HashMap<String, String>>,
        records_hits: Arc<AtomicUsize>,
        file_hits: Arc<AtomicUsize>,
        fail_records: Arc<AtomicBool>,
    }
    let files: HashMap<String, String> = records
        .iter()
        .map(|r| (r.name.clone(), r.name.clone()))
        .collect();
    let records_hits = Arc::new(AtomicUsize::new(0));
    let file_hits = Arc::new(AtomicUsize::new(0));
    let fail_records = Arc::new(AtomicBool::new(false));
    let stub_state = StubCatalogState {
        records: Arc::new(records.clone()),
        files: Arc::new(files),
        records_hits: records_hits.clone(),
        file_hits: file_hits.clone(),
        fail_records: fail_records.clone(),
    };

    let router = Router::new()
        .route(
            "/records",
            get(|State(state): State<StubCatalogState>| async move {
                state.records_hits.fetch_add(1, Ordering::Relaxed);
                if state.fail_records.load(Ordering::Relaxed) {
                    return (StatusCode::SERVICE_UNAVAILABLE, "outage").into_response();
                }
                Json(json!({ "data": state.records.as_ref() })).into_response()
            }),
        )
        .route(
            "/files/{name}",
            get(
                |AxumPath(name): AxumPath<String>, State(state): State<StubCatalogState>| async move {
                    state.file_hits.fetch_add(1, Ordering::Relaxed);
                    if name == "tampered.bin" {
                        return (StatusCode::OK, "wrong-bytes").into_response();
                    }
                    match state.files.get(&name) {
                        Some(body) => (StatusCode::OK, body.clone()).into_response(),
                        None => (StatusCode::NOT_FOUND, "missing").into_response(),
                    }
                },
            ),
        )
        .with_state(stub_state);

    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    tokio::spawn(async move {
        axum::serve(listener, router).await.unwrap();
    });

    let scratch = std::env::temp_dir().join(format!(
        "mol-bergamot-reg-{}-{}",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    ));
    let store = ModelStore::new(ModelStoreOptions {
        cache_dir: scratch.clone(),
        records_url: format!("{base}/records"),
        attachments_url: format!("{base}/"),
        glue_url: format!("{base}/files/glue.js"),
        records_max_age: Duration::from_secs(60),
        ..ModelStoreOptions::default()
    })
    .unwrap();

    let fetched = store.records().await.unwrap();
    let spec = store
        .ensure_model(&select_model_set(&fetched, "en", "de").unwrap())
        .await
        .unwrap();
    assert_eq!(spec.key, "en-de@2.1");
    assert_eq!(
        std::fs::read_to_string(&spec.files.model).unwrap(),
        "model.ende.2.1"
    );
    let hits_before = (
        records_hits.load(Ordering::Relaxed),
        file_hits.load(Ordering::Relaxed),
    );
    // Second call hits memory/disk caches with zero additional HTTP fetches.
    let _ = store
        .ensure_model(&select_model_set(&store.records().await.unwrap(), "en", "de").unwrap())
        .await
        .unwrap();
    assert_eq!(
        (
            records_hits.load(Ordering::Relaxed),
            file_hits.load(Ordering::Relaxed)
        ),
        hits_before
    );

    // Expired TTL + 503 outage falls back cleanly to stale on-disk records.json.
    fail_records.store(true, Ordering::Relaxed);
    let stale_store = ModelStore::new(ModelStoreOptions {
        cache_dir: scratch.clone(),
        records_url: format!("{base}/records"),
        attachments_url: format!("{base}/"),
        glue_url: format!("{base}/files/glue.js"),
        records_max_age: Duration::ZERO,
        ..ModelStoreOptions::default()
    })
    .unwrap();
    assert!(!stale_store.records().await.unwrap().is_empty());

    // Hash mismatch is refused and leaves no file at destination.
    let bad_dest = scratch.join("bad.bin");
    let bad_err = download_verified(
        &molecule_api_ai_translation_madlad::bergamot::HttpBergamotFetcher::default(),
        &format!("{base}/files/tampered.bin"),
        &sha256_hex(b"expected-bytes"),
        None,
        &bad_dest,
    )
    .await
    .unwrap_err();
    assert!(matches!(bad_err, BergamotError::HashMismatch { .. }));
    assert_eq!(bad_err.code(), "HASH_MISMATCH");
    assert!(!bad_dest.exists());

    // 3. BergamotProvider with custom BergamotEngine: UNSUPPORTED_LANGUAGE_PAIR, languages, usage.
    struct EchoEngine(Arc<Mutex<Vec<BergamotRequest>>>);
    #[async_trait::async_trait]
    impl BergamotEngine for EchoEngine {
        async fn translate(&self, req: BergamotRequest) -> Result<Vec<String>, BergamotError> {
            self.0.lock().unwrap().push(req.clone());
            Ok(req.texts.into_iter().map(|t| format!("OK:{t}")).collect())
        }
        async fn close(&self) -> Result<(), BergamotError> {
            Ok(())
        }
    }

    fail_records.store(false, Ordering::Relaxed);
    let seen_reqs = Arc::new(Mutex::new(Vec::new()));
    let provider = create_provider(BergamotConfig {
        cache_dir: Some(scratch.clone()),
        records_url: Some(format!("{base}/records")),
        attachments_url: Some(format!("{base}/")),
        glue_url: Some(format!("{base}/files/glue.js")),
        engine: Some(Arc::new(EchoEngine(seen_reqs.clone()))),
        ..BergamotConfig::default()
    })
    .unwrap();

    let unsupported = provider
        .translate_detailed(&TranslateParams::new(Text::One("Hi".into()), "kk"))
        .await
        .unwrap_err();
    assert_eq!(unsupported.code(), "UNSUPPORTED_LANGUAGE_PAIR");
    assert!(unsupported.to_string().contains("en→kk"));
    assert_eq!(HttpError::from(unsupported), HttpError::InvalidRequest);

    // Same-language request returns unchanged without invoking engine.
    let same = provider
        .translate(&TranslateParams::new(Text::One("Hi".into()), "EN-us"))
        .await
        .unwrap();
    assert_eq!(same.translations[0].text, "Hi");
    assert!(seen_reqs.lock().unwrap().is_empty());

    let targets: Vec<String> = provider
        .supported_languages(Some(LanguageType::Target))
        .await
        .unwrap()
        .into_iter()
        .map(|l| l.language)
        .collect();
    assert_eq!(targets, vec!["de", "en", "ja"]);
    let sources: Vec<String> = provider
        .supported_languages(Some(LanguageType::Source))
        .await
        .unwrap()
        .into_iter()
        .map(|l| l.language)
        .collect();
    assert_eq!(sources, vec!["en", "fr"]);

    provider.close().await.unwrap();
    let _ = std::fs::remove_dir_all(&scratch);
}

#[tokio::test]
async fn bergamot_node_worker_engine_executes_direct_pivot_lru_eviction_and_whitespace_contract() {
    use std::collections::HashMap;

    use axum::{extract::Path as AxumPath, http::StatusCode, response::IntoResponse};
    use molecule_api_ai_translation_madlad::bergamot::{
        BergamotConfig, BergamotError, ModelAttachment, ModelRecord, ModelStore, ModelStoreOptions,
        NodeBergamotEngine, RuntimeFiles, WorkerEngineOptions, create_provider, sha256_hex,
    };

    let mk_record = |from: &str, to: &str, role: &str, ver: &str| {
        let name = format!("{role}.{from}{to}.{ver}");
        ModelRecord {
            name: name.clone(),
            from_lang: from.to_owned(),
            to_lang: to.to_owned(),
            version: ver.to_owned(),
            file_type: role.to_owned(),
            filter_expression: None,
            attachment: ModelAttachment {
                hash: sha256_hex(name.as_bytes()),
                size: name.len() as u64,
                location: format!("files/{name}"),
            },
        }
    };
    let mut records = Vec::new();
    for (from, to, ver) in [
        ("en", "de", "2.1"),
        ("fr", "en", "1.0"),
        ("en", "ja", "2.3"),
        ("en", "es", "2.0"),
    ] {
        for role in ["model", "lex", "vocab"] {
            records.push(mk_record(from, to, role, ver));
        }
    }
    let files: HashMap<String, String> = records
        .iter()
        .map(|r| (r.name.clone(), r.name.clone()))
        .collect();
    let router = Router::new()
        .route(
            "/records",
            get({
                let recs = Arc::new(records);
                move || {
                    let recs = Arc::clone(&recs);
                    async move { Json(json!({ "data": recs.as_ref() })) }
                }
            }),
        )
        .route(
            "/files/{name}",
            get({
                let files = Arc::new(files);
                move |AxumPath(name): AxumPath<String>| {
                    let files = Arc::clone(&files);
                    async move {
                        match files.get(&name) {
                            Some(body) => (StatusCode::OK, body.clone()).into_response(),
                            None => (StatusCode::NOT_FOUND, "missing").into_response(),
                        }
                    }
                }
            }),
        );
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    tokio::spawn(async move {
        axum::serve(listener, router).await.unwrap();
    });

    let scratch = std::env::temp_dir().join(format!(
        "mol-bergamot-node-{}-{}",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    ));
    std::fs::create_dir_all(&scratch).unwrap();
    let wasm_path = scratch.join("stub-bergamot.wasm");
    let glue_path = scratch.join("stub-bergamot.js");
    std::fs::write(&wasm_path, b"\0asm\x01\0\0\0").unwrap();
    // Synthetic Bergamot embind loader matching Firefox's bergamot-translator.js interface.
    std::fs::write(
        &glue_path,
        r#"
function loadBergamot(cfg) {
  const mod = {
    AlignedMemory: class {
      constructor(len) { this.buf = new Uint8Array(len); }
      getByteArrayView() { return this.buf; }
      delete() {}
    },
    AlignedMemoryList: class {
      constructor() { this.items = []; }
      push_back(v) { this.items.push(v); }
      delete() {}
    },
    TranslationModel: class {
      constructor(from, to) { this.from = from; this.to = to; }
      delete() {}
    },
    VectorString: class {
      constructor() { this.items = []; }
      push_back(s) { this.items.push(s); }
      size() { return this.items.length; }
      get(i) { return this.items[i]; }
      delete() {}
    },
    VectorResponseOptions: class {
      constructor() { this.items = []; }
      push_back(o) { this.items.push(o); }
      get(i) { return this.items[i]; }
      delete() {}
    },
    BlockingService: class {
      translate(model, texts, opts) {
        const res = [];
        for (let i = 0; i < texts.size(); i++) {
          const text = texts.get(i);
          const html = opts.get(i).html;
          // Simulate a dropped plain token on "DROP" to verify HTML retry end-to-end.
          const out = (!html && text.includes('DROP'))
            ? `${model.from}->${model.to}:dropped`
            : `${model.from}->${model.to}[${html ? 'html' : 'txt'}]:${text}`;
          res.push({ getTranslatedText: () => out });
        }
        return { size: () => res.length, get: (i) => res[i], delete() {} };
      }
      translateViaPivoting(m1, m2, texts, opts) {
        const res = [];
        for (let i = 0; i < texts.size(); i++) {
          const text = texts.get(i);
          const html = opts.get(i).html;
          const out = `${m1.from}->${m1.to}->${m2.to}[${html ? 'html' : 'txt'}]:${text}`;
          res.push({ getTranslatedText: () => out });
        }
        return { size: () => res.length, get: (i) => res[i], delete() {} };
      }
    }
  };
  setTimeout(() => cfg.onRuntimeInitialized(), 0);
  return mod;
}
"#,
    )
    .unwrap();

    // Config rejects mismatched wasm_path/glue_path or zero workers.
    assert!(matches!(
        create_provider(BergamotConfig {
            wasm_path: Some(wasm_path.clone()),
            ..BergamotConfig::default()
        }),
        Err(BergamotError::InvalidConfig(_))
    ));
    assert!(matches!(
        create_provider(BergamotConfig {
            workers: Some(0),
            ..BergamotConfig::default()
        }),
        Err(BergamotError::InvalidConfig(_))
    ));

    let store = Arc::new(
        ModelStore::new(ModelStoreOptions {
            cache_dir: scratch.join("cache"),
            records_url: format!("{base}/records"),
            attachments_url: format!("{base}/"),
            glue_url: format!("{base}/files/unused"),
            ..ModelStoreOptions::default()
        })
        .unwrap(),
    );
    let node_engine = Arc::new(
        NodeBergamotEngine::new(WorkerEngineOptions {
            store: Arc::clone(&store),
            local_runtime: Some(RuntimeFiles {
                wasm_path,
                glue_path,
            }),
            workers: 2,
            max_loaded_routes: 1,
            node_binary: std::path::PathBuf::from("node"),
        })
        .unwrap(),
    );
    let provider = create_provider(BergamotConfig {
        cache_dir: Some(scratch.join("cache")),
        records_url: Some(format!("{base}/records")),
        attachments_url: Some(format!("{base}/")),
        glue_url: Some(format!("{base}/files/unused")),
        engine: Some(Arc::clone(&node_engine)
            as Arc<
                dyn molecule_api_ai_translation_madlad::bergamot::BergamotEngine,
            >),
        ..BergamotConfig::default()
    })
    .unwrap();

    // 1. Direct en->de across 2 Node workers: whitespace preservation, blank pass-through,
    //    protect token preservation, AND automatic HTML retry on dropped token.
    let mut direct = TranslateParams::new(
        Text::Many(vec![
            "  Hello {name}  ".into(),
            "   ".into(),
            "DROP {id} & more".into(),
            "Fourth".into(),
        ]),
        "de",
    );
    direct.protect = vec!["{name}".into(), "{id}".into()];
    let direct_res = provider.translate(&direct).await.unwrap();
    assert_eq!(
        direct_res.translations[0].text,
        "  en->de[txt]:Hello {name}  "
    );
    assert_eq!(direct_res.translations[1].text, "   ");
    assert_eq!(
        direct_res.translations[2].text,
        "en->de[html]:DROP {id} & more"
    );
    assert_eq!(direct_res.translations[3].text, "en->de[txt]:Fourth");
    assert_eq!(node_engine.active_route_count().await, 1);

    // 2. Pivot fr->ja through English (triggers translateViaPivoting + LRU eviction of en->de).
    let mut pivot = TranslateParams::new(Text::One("Bonjour".into()), "ja");
    pivot.source_lang = Some("fr".into());
    let pivot_res = provider.translate(&pivot).await.unwrap();
    assert_eq!(pivot_res.translations[0].text, "fr->en->ja[txt]:Bonjour");
    assert_eq!(node_engine.active_route_count().await, 1);

    // 3. Third route en->es (evicts fr->ja cleanly with max_loaded_pairs = 1).
    let es_res = provider
        .translate(&TranslateParams::new(Text::One("Checkout".into()), "es"))
        .await
        .unwrap();
    assert_eq!(es_res.translations[0].text, "en->es[txt]:Checkout");
    assert_eq!(node_engine.active_route_count().await, 1);

    // 4. close() shuts down all Node workers and rejects further translations with Closed.
    provider.close().await.unwrap();
    assert_eq!(node_engine.active_route_count().await, 0);
    assert_eq!(
        provider
            .translate_detailed(&TranslateParams::new(Text::One("After".into()), "de"))
            .await
            .unwrap_err(),
        BergamotError::Closed
    );

    let _ = std::fs::remove_dir_all(&scratch);
}
