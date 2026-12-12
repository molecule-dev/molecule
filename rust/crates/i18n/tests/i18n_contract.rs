use std::{process::Command, sync::Arc};

use molecule_api::bond::Registry;
use molecule_api::i18n::{
    I18N, Interpolation, TranslateOptions, Translation, Translations, Translator, Values,
    has_provider, interpolate, register_locale_module, set_provider, translate,
};
use molecule_api_catalogs::{locale_catalog, locale_packages};
use molecule_api_i18n_simple::{
    DateOptions, DateStyle, DateTimeOptions, Direction, FormatError, ListKind, LocaleConfig,
    LocaleSupportRequired, NumberOptions, NumberStyle, NumberUnit, RelativeUnit, Simple, TimeStyle,
    application_provider, date_interpolation, format_calendar_date, get_plural_form,
    plural_category, with_locale_provider,
};

fn messages(entries: &[(&str, &str)]) -> Translations {
    entries
        .iter()
        .map(|(key, value)| ((*key).to_owned(), Translation::Text((*value).to_owned())))
        .collect()
}

fn text(value: &str) -> Interpolation {
    Interpolation::Text(value.to_owned())
}

#[test]
fn application_locale_controls_bind_lazily_and_respect_translation_only_providers() {
    struct TranslationOnly;

    impl Translator for TranslationOnly {
        fn translate(&self, key: &str, _: Option<&Values>, _: TranslateOptions<'_>) -> String {
            format!("rust-custom:{key}")
        }
    }

    let app = Registry::default();
    let other = Registry::default();
    assert!(!has_provider(&app));
    assert_eq!(
        with_locale_provider(&app, |provider| provider.locale()).unwrap(),
        "en"
    );
    assert!(has_provider(&app));
    assert!(!has_provider(&other));
    with_locale_provider(&app, |provider| {
        register_locale_module(provider, [("fr", messages(&[("welcome", "Bienvenue")]))]);
        provider.set_locale("fr").unwrap();
    })
    .unwrap();
    assert_eq!(
        translate(&app, "welcome", None, Default::default()),
        "Bienvenue"
    );

    set_provider(&app, Arc::new(TranslationOnly)).unwrap();
    assert_eq!(
        with_locale_provider(&app, |provider| provider.locale()),
        Err(LocaleSupportRequired)
    );
    assert_eq!(
        translate(&app, "welcome", None, Default::default()),
        "rust-custom:welcome"
    );
    assert_eq!(
        with_locale_provider(&other, |provider| provider.locale()).unwrap(),
        "en"
    );
}

#[test]
fn iso_year_and_month_default_to_the_first_calendar_day() {
    let provider = Simple::fallback("en");
    for (reduced, complete) in [("2026", "2026-01-01"), ("2024-02", "2024-02-01")] {
        assert_eq!(
            provider.format_date(reduced, DateOptions::default()),
            provider.format_date(complete, DateOptions::default())
        );
    }
    assert_eq!(
        provider.format_date("2026-13", DateOptions::default()),
        Err(FormatError::InvalidDate)
    );
}

#[test]
fn iso_times_allow_omitted_seconds_and_reject_leap_seconds() {
    let provider = Simple::fallback("en");
    let options = DateTimeOptions {
        date_style: Some(DateStyle::Numeric),
        time_style: Some(TimeStyle::Medium),
        ..Default::default()
    };
    for (short, complete) in [
        ("2026-04-25T10:37Z", "2026-04-25T10:37:00Z"),
        ("2026-04-25T10:37+03:00", "2026-04-25T07:37:00Z"),
        ("2026-04-25T10:37", "2026-04-25T10:37:00"),
    ] {
        let complete = provider.format_date_time(complete, options).unwrap();
        assert_eq!(provider.format_date_time(short, options).unwrap(), complete);
    }
    for invalid in ["2026-04-25T10:37:60Z", "2026-04-25T10:37:60"] {
        assert_eq!(
            provider.format_date_time(invalid, options),
            Err(FormatError::InvalidDate)
        );
    }
}

#[test]
fn locale_controls_and_formatting_follow_the_application_provider() {
    let registry = Registry::default();
    let another = Registry::default();
    assert!(!has_provider(&registry));
    let translator = application_provider(&registry);
    assert!(has_provider(&registry));
    assert!(Arc::ptr_eq(&translator, &application_provider(&registry)));
    assert!(!has_provider(&another));
    let provider = translator.locale_provider().unwrap();
    assert_eq!(provider.locale(), "en");
    provider.add_translations("ar", messages(&[("welcome", "rust-welcome")]), Some("demo"));
    provider.add_locale(LocaleConfig {
        code: "ar".to_owned(),
        name: "Arabic".to_owned(),
        direction: Some(Direction::Rtl),
        ..LocaleConfig::default()
    });
    provider.set_locale("ar").unwrap();
    assert_eq!(provider.direction(), Direction::Rtl);
    assert_eq!(provider.locales().len(), 2);
    assert!(provider.exists("demo.welcome", None));
    assert_eq!(
        translate(&registry, "demo.welcome", None, TranslateOptions::default()),
        "rust-welcome"
    );
    provider.set_locale("en").unwrap();
    assert_eq!(
        provider
            .format_number(1234.5, NumberOptions::default())
            .unwrap(),
        "1,234.5"
    );
    assert_eq!(
        provider.format_list(&["one", "two"], ListKind::Conjunction),
        "one and two"
    );
    assert!(
        provider
            .format_date("2026-01-01".into(), DateOptions::default())
            .is_ok()
    );
    let clock = provider
        .format_date_time(
            "2026-04-25T10:37:42Z".into(),
            DateTimeOptions {
                time_style: Some(TimeStyle::Medium),
                ..DateTimeOptions::default()
            },
        )
        .unwrap();
    assert!(clock.contains(":42"));
    let now = chrono::Utc::now().timestamp_millis();
    assert_eq!(
        provider
            .format_relative_time(now, Some(RelativeUnit::Day))
            .unwrap(),
        "today"
    );

    let custom = Arc::new(Simple::new("fr", Vec::new()));
    custom.set_locale("fr").unwrap();
    set_provider(&registry, custom).unwrap();
    assert_eq!(
        application_provider(&registry)
            .locale_provider()
            .unwrap()
            .locale(),
        "fr"
    );
    assert_eq!(provider.locale(), "en");
}

#[test]
fn core_fallback_keeps_its_own_locale_rules_after_typed_module_registration() {
    let registry = Registry::default();
    assert_eq!(
        translate(&registry, "item", None, Default::default()),
        "item"
    );
    assert!(!has_provider(&registry));

    let translator = application_provider(&registry);
    let provider = translator.locale_provider().unwrap();
    assert_eq!(provider.locales()[0].name, "en");
    register_locale_module(
        provider,
        [
            ("en", messages(&[("onlyEnglish", "English")])),
            ("zhTW", messages(&[("hello", "你好")])),
            ("empty", Translations::new()),
            ("ar-SY", messages(&[("item", "عنصر"), ("item_one", "واحد")])),
        ],
    );
    assert_eq!(
        provider
            .locales()
            .into_iter()
            .map(|locale| locale.code)
            .collect::<Vec<_>>(),
        ["en", "zh-TW", "ar-SY"]
    );
    assert_eq!(provider.set_locale("zhTW").unwrap_err().0, "zhTW");
    provider.set_locale("zh-TW").unwrap();
    assert_eq!(
        translate(&registry, "hello", None, Default::default()),
        "你好"
    );
    provider.set_locale("ar-SY").unwrap();
    assert_eq!(provider.direction(), Direction::Rtl);
    assert!(!provider.exists("onlyEnglish", None));
    assert_eq!(
        translate(&registry, "onlyEnglish", None, Default::default()),
        "English"
    );
    assert_eq!(
        translate(
            &registry,
            "item",
            None,
            TranslateOptions {
                locale: Some(""),
                count: Some(1.0),
                ..Default::default()
            }
        ),
        "عنصر"
    );

    let reference = 1_700_000_000_000;
    assert_eq!(
        Simple::fallback("en")
            .format_relative_time_at(reference + 59_999, reference, None)
            .unwrap(),
        "in 1 minute"
    );
    assert_eq!(
        Simple::default()
            .format_relative_time_at(reference + 59_999, reference, None)
            .unwrap(),
        "in 60 seconds"
    );
}

#[test]
fn registering_locale_metadata_preserves_each_provider_translation_contract() {
    let config = || LocaleConfig {
        code: "fr".to_owned(),
        name: "French".to_owned(),
        translations: messages(&[("seeded", "Bonjour")]),
        ..LocaleConfig::default()
    };

    let core = Simple::fallback("en");
    core.add_locale(config());
    core.set_locale("fr").unwrap();
    assert_eq!(
        core.translate("seeded", None, TranslateOptions::default()),
        "seeded"
    );
    assert!(core.locales()[1].translations.contains_key("seeded"));
    core.add_translations("fr", messages(&[("loaded", "Salut")]), None);
    core.add_locale(config());
    assert_eq!(
        core.translate("loaded", None, TranslateOptions::default()),
        "Salut"
    );
    assert!(core.exists("loaded", None));
    assert!(!core.locales()[1].translations.contains_key("loaded"));

    let simple = Simple::default();
    simple.add_translations("fr", messages(&[("loaded", "Salut")]), None);
    simple.add_locale(config());
    simple.set_locale("fr").unwrap();
    assert_eq!(
        simple.translate("seeded", None, TranslateOptions::default()),
        "Bonjour"
    );
    assert!(!simple.exists("loaded", None));
}

#[test]
fn locale_merge_and_interpolation_follow_shared_typescript_boundaries() {
    let provider = Simple::default();
    let translations = serde_json::from_value(serde_json::json!({
        "nested": { "kept": "first", "constructor": {"hidden": "discarded"} },
        "prototype": { "hidden": "discarded" }
    }))
    .unwrap();
    provider.add_translations("en", translations, None);
    provider.add_translations("en", messages(&[("written", "second")]), Some("nested"));
    provider.add_translations(
        "en",
        messages(&[("hidden", "discarded")]),
        Some("__proto__"),
    );
    assert!(provider.exists("nested.kept", None));
    assert!(provider.exists("nested.written", None));
    assert!(!provider.exists("nested.constructor.hidden", None));
    assert!(!provider.exists("prototype.hidden", None));
    assert!(!provider.exists("__proto__.hidden", None));

    let values = Values::from([
        ("label".into(), Interpolation::Text("rust".into())),
        ("zero".into(), Interpolation::Number(-0.0)),
        ("large".into(), Interpolation::Number(1e21)),
        ("small".into(), Interpolation::Number(-1e-7)),
        ("decimal".into(), Interpolation::Number(1e-6)),
        ("infinite".into(), Interpolation::Number(f64::INFINITY)),
    ]);
    assert_eq!(
        interpolate(
            "{{\u{feff}label }} {{\u{0085}label}} {{zero}} {{large}} {{small}} {{decimal}} {{infinite}}",
            &values
        ),
        "rust {{\u{0085}label}} 0 1e+21 -1e-7 0.000001 Infinity"
    );
}

#[test]
#[ignore = "requires the pinned published core and simple i18n providers"]
fn translation_registry_matches_published_provider_contract() {
    let output = Command::new("node")
        .env_clear()
        .env("PATH", std::env::var_os("PATH").unwrap())
        .env(
            "MOLECULE_TEST_I18N_CORE_JS_MODULE",
            std::env::var_os("MOLECULE_TEST_I18N_CORE_JS_MODULE").unwrap(),
        )
        .env(
            "MOLECULE_TEST_I18N_SIMPLE_JS_MODULE",
            std::env::var_os("MOLECULE_TEST_I18N_SIMPLE_JS_MODULE").unwrap(),
        )
        .arg(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/tests/translation-reference.mjs"
        ))
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    let reference: serde_json::Value = serde_json::from_slice(&output.stdout).unwrap();
    let registry = Registry::default();
    let values = Values::from([("name".into(), text("Rust"))]);
    let read = |key| translate(&registry, key, None, TranslateOptions::default());
    let unbonded = serde_json::json!([
        translate(
            &registry,
            "absent",
            Some(&values),
            TranslateOptions {
                default_value: Some("Hello {{ name }}"),
                ..Default::default()
            }
        ),
        translate(
            &registry,
            "absent",
            None,
            TranslateOptions {
                default_value: Some(""),
                ..Default::default()
            }
        ),
        has_provider(&registry)
    ]);
    assert_eq!(unbonded, reference["unbonded"]);

    let translator = application_provider(&registry);
    assert!(Arc::ptr_eq(&translator, &application_provider(&registry)));
    let provider = translator.locale_provider().unwrap();
    register_locale_module(
        provider,
        [
            ("en", messages(&[("onlyEnglish", "English")])),
            ("zhTW", messages(&[("welcome", "你好，{{ name }}")])),
            ("ar-SY", messages(&[("item", "عنصر"), ("item_one", "واحد")])),
            ("empty", Translations::new()),
        ],
    );
    provider.add_locale(LocaleConfig {
        code: "fr".into(),
        name: "French".into(),
        translations: messages(&[("seeded", "Bonjour")]),
        ..Default::default()
    });
    provider.add_translations(
        "fr",
        serde_json::from_value(serde_json::json!({"nested.key":"flat","nested":{"key":"nested"}}))
            .unwrap(),
        None,
    );
    provider.add_translations("fr", messages(&[("introduced", "merged")]), Some("nested"));
    provider.set_locale("fr").unwrap();
    let mut fallback = serde_json::json!([
        has_provider(&registry),
        provider.locale(),
        provider
            .locales()
            .into_iter()
            .map(|locale| (locale.code, locale.name))
            .collect::<Vec<_>>(),
        read("onlyEnglish"),
        provider.exists("onlyEnglish", None),
        read("seeded"),
        provider
            .locales()
            .into_iter()
            .find(|locale| locale.code == "fr")
            .unwrap()
            .translations["seeded"],
        read("nested.key"),
        read("nested.introduced"),
        translate(
            &registry,
            "welcome",
            Some(&values),
            TranslateOptions {
                locale: Some("zh-TW"),
                ..Default::default()
            }
        ),
        provider.locale(),
    ]);
    provider.set_locale("ar-SY").unwrap();
    fallback.as_array_mut().unwrap().extend([
        serde_json::json!(translate(
            &registry,
            "item",
            None,
            TranslateOptions {
                locale: Some(""),
                count: Some(1.0),
                ..Default::default()
            }
        )),
        serde_json::json!(provider.direction()),
    ]);
    assert_eq!(fallback, reference["fallback"]);
    assert_eq!(
        provider.set_locale("zhTW").unwrap_err().to_string(),
        "Locale \"zhTW\" not found"
    );

    let custom = Arc::new(Simple::default());
    custom.add_translations(
        "en",
        messages(&[
            ("note_one", "{{count}} note"),
            ("note_other", "{{count}} notes"),
        ]),
        None,
    );
    set_provider(&registry, custom).unwrap();
    let note = |count| {
        translate(
            &registry,
            "note",
            Some(&Values::new()),
            TranslateOptions {
                count: Some(count),
                ..Default::default()
            },
        )
    };
    assert_eq!(
        serde_json::json!([
            with_locale_provider(&registry, |provider| provider.locale()).unwrap(),
            note(1.0),
            note(3.0)
        ]),
        reference["bonded"]
    );

    let counts = [
        -3.0,
        -1.0,
        0.0,
        0.0004,
        0.0005,
        1.0,
        1.0004,
        1.0005,
        2.0,
        3.0,
        11.0,
        101.0,
        1_000_000.0,
    ];
    let plural: Vec<_> = ["ar", "en-US", "fr", "lt", "pl", "ru", "zh-TW"]
        .into_iter()
        .flat_map(|locale| {
            counts
                .into_iter()
                .map(move |count| plural_category(locale, count))
        })
        .collect();
    assert_eq!(serde_json::json!(plural), reference["plural"]);

    let template = "{{{name}}} {{\u{feff}name}} {{\u{0085}name}} {{ missing }} {{ invalid-name }} {{zero}} {{large}} {{small}} {{number}}";
    let mut values = values;
    values.extend([
        ("zero".into(), Interpolation::Number(-0.0)),
        ("large".into(), Interpolation::Number(1e21)),
        ("small".into(), Interpolation::Number(-1e-7)),
        (
            "number".into(),
            Interpolation::Number(1_000_000_000_000_000_100.0),
        ),
    ]);
    assert_eq!(interpolate(template, &values), reference["interpolation"]);
}

#[test]
fn currency_formatting_uses_locale_symbols_signs_and_currency_precision() {
    let provider = Simple::new("en-US", Vec::new());
    let currency = |code: &str| NumberOptions {
        style: NumberStyle::Currency(code.parse().unwrap()),
        ..NumberOptions::default()
    };
    assert_eq!(
        provider.format_number(-1234.5, currency("usd")).unwrap(),
        "-$1,234.50"
    );
    assert_eq!(
        provider.format_number(-1234.5, currency("KWD")).unwrap(),
        "-KWD\u{a0}1,234.500"
    );
    assert_eq!(
        provider
            .format_number(
                1234.5,
                NumberOptions {
                    use_grouping: Some(false),
                    maximum_fraction_digits: Some(1),
                    ..currency("USD")
                }
            )
            .unwrap(),
        "$1234.5",
    );
    provider.add_locale(LocaleConfig {
        code: "fr-FR".into(),
        name: "French".into(),
        ..LocaleConfig::default()
    });
    provider.set_locale("fr-FR").unwrap();
    assert_eq!(
        provider.format_number(-1234.5, currency("EUR")).unwrap(),
        "-1\u{202f}234,50\u{a0}€",
    );
}

#[test]
fn translation_fallback_interpolates_explicit_defaults_and_uses_flat_keys_first() {
    let registry = Registry::default();
    let values = Values::from([("name".to_owned(), text("Rust"))]);
    let defaults = TranslateOptions {
        default_value: Some("Hello {{ name }} {{ missing }}"),
        ..TranslateOptions::default()
    };
    assert_eq!(
        translate(&registry, "unknown", Some(&values), defaults),
        "Hello Rust {{missing}}"
    );
    assert_eq!(
        interpolate("{{bad-key}} {{ bad {{ name }} }}", &values),
        "{{bad-key}} {{ bad Rust }}"
    );
    assert_eq!(
        translate(
            &registry,
            "unknown",
            None,
            TranslateOptions {
                default_value: Some(""),
                ..TranslateOptions::default()
            }
        ),
        ""
    );

    let provider = Arc::new(Simple::default());
    provider.add_translations(
        "en",
        messages(&[("onlyEnglish", "Fallback {{name}}")]),
        None,
    );
    provider.add_translations(
        "fr",
        messages(&[("one", "Un"), ("nested", "Local")]),
        Some("billing"),
    );
    provider.add_translations("fr", messages(&[("two", "Deux")]), Some("billing"));
    provider.add_translations("fr", messages(&[("billing.nested", "Priorité")]), None);
    provider.set_locale("fr").unwrap();
    registry.bond(I18N, Arc::clone(&provider) as Arc<dyn Translator>);
    assert_eq!(
        translate(&registry, "billing.one", None, TranslateOptions::default()),
        "Un"
    );
    assert_eq!(
        translate(&registry, "billing.two", None, TranslateOptions::default()),
        "Deux"
    );
    assert_eq!(
        translate(
            &registry,
            "billing.nested",
            None,
            TranslateOptions::default()
        ),
        "Priorité"
    );
    assert_eq!(
        translate(
            &registry,
            "onlyEnglish",
            Some(&values),
            TranslateOptions::default()
        ),
        "Fallback Rust"
    );
    assert!(provider.exists("onlyEnglish", Some("es-MX")));
    assert!(!provider.exists("missing", None));
    assert!(provider.set_locale("rust-unknown-locale").is_err());
    assert_eq!(provider.locale(), "fr");
}

#[test]
fn plural_rules_match_intl_half_expand_thousandth_boundaries() {
    let cases = [
        ("en", ["one", "other", "other", "other", "other", "other"]),
        ("ar", ["one", "other", "two", "other", "other", "other"]),
        ("ru", ["one", "other", "few", "other", "other", "other"]),
        ("pl", ["one", "other", "few", "other", "other", "other"]),
    ];
    let samples = [0.9995, 1.0005, 1.9995, 2.0005, -1.0005, 10.0005];
    for (locale, expected) in cases {
        for (count, category) in samples.into_iter().zip(expected) {
            assert_eq!(plural_category(locale, count), category, "{locale} {count}");
        }
        assert_eq!(plural_category(locale, f64::INFINITY), "other");
        assert_eq!(plural_category(locale, f64::NAN), "other");
    }
}

#[test]
fn cldr_pluralization_precedes_base_keys_and_request_overrides_are_isolated() {
    for (locale, values) in [
        (
            "en",
            [(0.0, "other"), (1.0, "one"), (1.1, "other"), (2.0, "other")],
        ),
        (
            "ar",
            [(0.0, "zero"), (1.0, "one"), (2.0, "two"), (3.0, "few")],
        ),
        (
            "ru",
            [(1.0, "one"), (2.0, "few"), (5.0, "many"), (1.5, "other")],
        ),
        (
            "zh-TW",
            [
                (0.0, "other"),
                (1.0, "other"),
                (2.0, "other"),
                (10.0, "other"),
            ],
        ),
    ] {
        for (number, expected) in values {
            assert_eq!(plural_category(locale, number), expected);
        }
    }
    let provider = Simple::default();
    provider.add_translations(
        "en",
        messages(&[
            ("item", "Base"),
            ("item_one", "{{count}} item"),
            ("item_other", "{{count}} items"),
        ]),
        None,
    );
    provider.add_translations(
        "fr",
        messages(&[
            ("item_one", "{{count}} élément"),
            ("item_other", "{{count}} éléments"),
        ]),
        None,
    );
    let translations = [
        ("en", 1.0, "1 item"),
        ("fr", 2.0, "2 éléments"),
        ("fr", 1.0, "1 élément"),
        ("en", 1.5, "1.5 items"),
    ];
    std::thread::scope(|scope| {
        for (locale, count, expected) in translations {
            let provider = &provider;
            scope.spawn(move || {
                for _ in 0..5 {
                    assert_eq!(
                        provider.translate(
                            "item",
                            None,
                            TranslateOptions {
                                count: Some(count),
                                locale: Some(locale),
                                default_value: None
                            }
                        ),
                        expected
                    );
                }
            });
        }
    });
    assert_eq!(provider.locale(), "en");
    let custom = Values::from([("count".to_owned(), text("many"))]);
    assert_eq!(
        provider.translate(
            "item",
            Some(&custom),
            TranslateOptions {
                count: Some(5.0),
                ..TranslateOptions::default()
            }
        ),
        "many items"
    );
}

#[test]
fn all_synced_locale_bundles_render_through_the_bond() {
    let registry = Registry::default();
    let packages = locale_packages().collect::<Vec<_>>();
    assert_eq!(packages.len(), 37);
    let mut rendered = 0;
    for package in packages {
        let provider = Arc::new(Simple::default());
        assert!(provider.add_bundle(package));
        registry.bond(I18N, provider);
        for (locale, catalog) in locale_catalog(package).unwrap() {
            for (key, expected) in &catalog.messages {
                let result = translate(
                    &registry,
                    key,
                    None,
                    TranslateOptions {
                        locale: Some(locale),
                        ..TranslateOptions::default()
                    },
                );
                assert_eq!(&result, expected, "{package} {locale} {key}");
                rendered += 1;
            }
        }
    }
    assert!(rendered > 24_000);
    assert!(Simple::bundled().exists("user.payment.verificationFailed", Some("zh-TW")));
}

#[test]
fn localized_numbers_and_lists_match_intl_examples() {
    let fr = Simple::new("fr", Vec::new());
    assert_eq!(
        fr.format_number(1234.5, NumberOptions::default()).unwrap(),
        "1\u{202f}234,5"
    );
    assert_eq!(
        fr.format_number(
            0.125,
            NumberOptions {
                style: NumberStyle::Percent,
                minimum_fraction_digits: Some(1),
                ..NumberOptions::default()
            }
        )
        .unwrap(),
        "12,5\u{a0}%"
    );
    let en = Simple::default();
    assert_eq!(
        en.format_number(
            -1234.125,
            NumberOptions {
                minimum_fraction_digits: Some(2),
                maximum_fraction_digits: Some(2),
                use_grouping: Some(false),
                ..NumberOptions::default()
            }
        )
        .unwrap(),
        "-1234.13"
    );
    assert_eq!(
        en.format_list(&["red", "blue"], ListKind::Disjunction),
        "red or blue"
    );
    let es = Simple::new("es", Vec::new());
    assert_eq!(
        es.format_list(&["España", "Suiza", "Italia"], ListKind::Conjunction),
        "España, Suiza e Italia"
    );
    assert_eq!(
        en.format_number(f64::NAN, NumberOptions::default())
            .unwrap(),
        "NaN"
    );
    assert_eq!(
        en.format_number(
            1.0,
            NumberOptions {
                minimum_fraction_digits: Some(4),
                maximum_fraction_digits: Some(3),
                ..NumberOptions::default()
            }
        ),
        Err(FormatError::FractionDigits)
    );
}

#[test]
#[ignore = "requires the pinned published core and simple i18n providers"]
fn special_numbers_match_published_intl_formatting() {
    #[derive(serde::Deserialize)]
    struct Case {
        locale: String,
        style: String,
        kind: String,
        expected: String,
    }
    let module_env = [
        "MOLECULE_TEST_I18N_CORE_JS_MODULE",
        "MOLECULE_TEST_I18N_SIMPLE_JS_MODULE",
    ];
    let mut command = Command::new("node");
    command
        .env_clear()
        .env("PATH", std::env::var_os("PATH").expect("node is in PATH"));
    for variable in module_env {
        command.env(
            variable,
            std::env::var_os(variable).expect("set the published i18n module path"),
        );
    }
    let output = command
        .arg(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/tests/number-reference.mjs"
        ))
        .output()
        .expect("the published i18n fixture starts");
    assert!(
        output.status.success(),
        "published i18n number fixture failed"
    );
    let cases: Vec<Case> = serde_json::from_slice(&output.stdout).unwrap();
    assert!(cases.len() >= 14_000);
    let mut mismatches = Vec::new();
    for case in cases {
        let style = match case.style.as_str() {
            "decimal" => NumberStyle::Decimal,
            "percent" => NumberStyle::Percent,
            style if style.starts_with("currency:") => {
                NumberStyle::Currency(style["currency:".len()..].parse().unwrap())
            }
            style if style.starts_with("unit:") => {
                NumberStyle::Unit(style["unit:".len()..].parse().unwrap())
            }
            _ => panic!("unsupported fixture style"),
        };
        let value = match case.kind.as_str() {
            "nan" => f64::NAN,
            "positive" => f64::INFINITY,
            "negative" => f64::NEG_INFINITY,
            _ => panic!("unknown fixture number"),
        };
        let options = NumberOptions {
            style,
            minimum_fraction_digits: Some(2),
            maximum_fraction_digits: Some(5),
            use_grouping: Some(false),
        };
        let native = Simple::new(&case.locale, Vec::new()).format_number(value, options);
        if native.as_ref() != Ok(&case.expected) {
            mismatches.push((case.locale, case.style, case.kind, native, case.expected));
        }
    }
    assert!(
        mismatches.is_empty(),
        "{} special number mismatches: {:?}",
        mismatches.len(),
        &mismatches[..mismatches.len().min(18)]
    );
}

#[test]
#[ignore = "requires the pinned published core and simple i18n providers and TZ=Etc/UTC"]
fn calendar_and_list_formats_match_published_intl() {
    #[derive(serde::Deserialize)]
    #[serde(
        tag = "kind",
        rename_all = "lowercase",
        rename_all_fields = "camelCase"
    )]
    enum Case {
        Date {
            locale: String,
            epoch: i64,
            date_style: Option<String>,
            time_style: Option<String>,
            expected: String,
        },
        List {
            locale: String,
            #[serde(rename = "type")]
            list_kind: String,
            values: Vec<String>,
            expected: String,
        },
        Relative {
            locale: String,
            epoch: i64,
            timestamp: i64,
            unit: Option<String>,
            is_fallback: bool,
            expected: String,
        },
        Interpolation {
            locale: String,
            timestamp: i64,
            template: String,
            expected: String,
        },
    }

    let mut command = Command::new("node");
    command
        .env_clear()
        .env("PATH", std::env::var_os("PATH").expect("node is in PATH"))
        .env("TZ", "Etc/UTC");
    for variable in [
        "MOLECULE_TEST_I18N_CORE_JS_MODULE",
        "MOLECULE_TEST_I18N_SIMPLE_JS_MODULE",
    ] {
        command.env(
            variable,
            std::env::var_os(variable).expect("set the published i18n module path"),
        );
    }
    let output = command
        .arg(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/tests/calendar-reference.mjs"
        ))
        .output()
        .expect("the published i18n fixture starts");
    assert!(
        output.status.success(),
        "published i18n calendar fixture failed"
    );
    let cases: Vec<Case> = serde_json::from_slice(&output.stdout).unwrap();
    assert_eq!(cases.len(), 780);
    let mut mismatches = Vec::new();
    for case in cases {
        let (label, native, expected) = match case {
            Case::Date {
                locale,
                epoch,
                date_style,
                time_style,
                expected,
            } => {
                let label = format!("{locale} date {epoch} {date_style:?} {time_style:?}");
                let options = DateTimeOptions {
                    date_style: date_style.as_deref().map(|style| match style {
                        "short" => DateStyle::Short,
                        "medium" => DateStyle::Medium,
                        "long" => DateStyle::Long,
                        "full" => DateStyle::Full,
                        _ => panic!("unknown fixture date style"),
                    }),
                    time_style: time_style.as_deref().map(|style| match style {
                        "short" => TimeStyle::Short,
                        "medium" => TimeStyle::Medium,
                        "long" => TimeStyle::Long,
                        "full" => TimeStyle::Full,
                        _ => panic!("unknown fixture time style"),
                    }),
                    ..Default::default()
                };
                (
                    label,
                    Simple::fallback(&locale).format_date_time(epoch, options),
                    expected,
                )
            }
            Case::List {
                locale,
                list_kind,
                values,
                expected,
            } => {
                let kind = match list_kind.as_str() {
                    "conjunction" => ListKind::Conjunction,
                    "disjunction" => ListKind::Disjunction,
                    "unit" => ListKind::Unit,
                    _ => panic!("unknown fixture list kind"),
                };
                (
                    format!("{locale} list {list_kind} {values:?}"),
                    Ok(Simple::fallback(&locale).format_list(&values, kind)),
                    expected,
                )
            }
            Case::Relative {
                locale,
                epoch,
                timestamp,
                unit,
                is_fallback,
                expected,
            } => {
                let label = format!(
                    "{locale} relative {} {unit:?} fallback={is_fallback}",
                    timestamp - epoch
                );
                let unit = unit.as_deref().map(|unit| match unit {
                    "minute" => RelativeUnit::Minute,
                    "day" => RelativeUnit::Day,
                    "week" => RelativeUnit::Week,
                    "quarter" => RelativeUnit::Quarter,
                    _ => panic!("unknown fixture relative unit"),
                });
                let provider = if is_fallback {
                    Simple::fallback(&locale)
                } else {
                    Simple::new(&locale, Vec::new())
                };
                (
                    label,
                    provider.format_relative_time_at(timestamp, epoch, unit),
                    expected,
                )
            }
            Case::Interpolation {
                locale,
                timestamp,
                template,
                expected,
            } => {
                let native = date_interpolation(&locale, timestamp).map(|date| {
                    interpolate(
                        &template,
                        &Values::from([
                            ("date".into(), date),
                            ("enabled".into(), Interpolation::Boolean(true)),
                            ("count".into(), Interpolation::Number(2.0)),
                        ]),
                    )
                });
                (
                    format!("{locale} date interpolation {timestamp}"),
                    native,
                    expected,
                )
            }
        };
        if native.as_ref() != Ok(&expected) {
            mismatches.push((label, native, expected));
        }
    }
    assert!(
        mismatches.is_empty(),
        "{} calendar, list, and interpolation mismatches: {mismatches:#?}",
        mismatches.len()
    );
}

#[test]
fn measurement_units_match_the_published_localized_number_formatter() {
    for (locale, value, unit, use_grouping, expected) in [
        ("en-US", 12345.6789, "meter", true, "12,345.679 m"),
        ("de-DE", 12345.6789, "meter", false, "12345,679 m"),
        (
            "fr-FR",
            18.5,
            "kilometer-per-hour",
            true,
            "18,5\u{202f}km/h",
        ),
        ("ar-EG", 2.0, "hour", true, "٢ س"),
        ("en-US", -1.025, "liter", false, "-1.025 L"),
    ] {
        let provider = Simple::new(locale, Vec::new());
        let options = NumberOptions {
            style: NumberStyle::Unit(unit.parse().unwrap()),
            use_grouping: Some(use_grouping),
            ..NumberOptions::default()
        };
        assert_eq!(provider.format_number(value, options).unwrap(), expected);
    }
    assert_eq!(
        "meter-per-second"
            .parse::<NumberUnit>()
            .unwrap()
            .identifier(),
        "meter-per-second"
    );
    for invalid in ["", "Meter", "furlong", "meter-per-hour-per-second"] {
        assert_eq!(invalid.parse::<NumberUnit>(), Err(FormatError::InvalidUnit));
    }
}

#[test]
fn relative_time_uses_raw_thresholds_and_explicit_units() {
    let provider = Simple::default();
    let reference = 1_700_000_000_000;
    for (delta, unit, expected) in [
        (0, None, "now"),
        (59_999, None, "in 60 seconds"),
        (60_000, None, "in 1 minute"),
        (-86_400_000, None, "yesterday"),
        (-129_600_000, Some(RelativeUnit::Day), "yesterday"),
        (-172_800_000, Some(RelativeUnit::Day), "2 days ago"),
        (1_209_600_000, Some(RelativeUnit::Week), "in 2 weeks"),
    ] {
        assert_eq!(
            provider
                .format_relative_time_at(reference + delta, reference, unit)
                .unwrap(),
            expected
        );
    }
}

#[test]
fn calendar_dates_use_typed_inputs_and_locale_patterns() {
    let date = chrono::NaiveDate::from_ymd_opt(2026, 4, 25).unwrap();
    for (locale, style, expected) in [
        ("en-US", DateStyle::Numeric, "4/25/2026"),
        ("en-US", DateStyle::Short, "4/25/26"),
        ("en-US", DateStyle::Medium, "Apr 25, 2026"),
        ("en-US", DateStyle::Long, "April 25, 2026"),
        ("en-US", DateStyle::Full, "Saturday, April 25, 2026"),
        ("fr-FR", DateStyle::Numeric, "25/04/2026"),
        ("fr-FR", DateStyle::Full, "samedi 25 avril 2026"),
    ] {
        assert_eq!(format_calendar_date(locale, date, style).unwrap(), expected);
    }

    let provider = Simple::new("en-US", Vec::new());
    let timestamp = chrono::DateTime::parse_from_rfc3339("2026-04-25T10:00:00Z").unwrap();
    let expected = provider
        .format_date(timestamp, DateOptions::default())
        .unwrap();
    assert_eq!(
        provider
            .format_date(timestamp.timestamp_millis(), DateOptions::default())
            .unwrap(),
        expected
    );
    assert_eq!(
        provider
            .format_date("2026-04-25T10:00:00Z", DateOptions::default())
            .unwrap(),
        expected
    );
    assert_eq!(
        provider.format_date("invalid", DateOptions::default()),
        Err(FormatError::InvalidDate)
    );
}

#[test]
fn locale_registration_preserves_native_name_and_explicit_direction() {
    let provider = Simple::default();
    assert_eq!(provider.direction(), Direction::Ltr);
    provider.add_locale(LocaleConfig {
        code: "ar".into(),
        name: "Arabic".into(),
        native_name: Some("العربية".into()),
        direction: Some(Direction::Rtl),
        ..LocaleConfig::default()
    });
    provider.set_locale("ar").unwrap();
    assert_eq!(provider.direction(), Direction::Rtl);
    let registered = provider.locales().pop().unwrap();
    assert_eq!(
        serde_json::to_value(registered).unwrap()["nativeName"],
        "العربية"
    );
}

#[test]
fn core_i18n_covers_rtl_languages_rfc2822_dates_lists_and_relative_options() {
    for rtl in ["ar", "ar-SA", "he", "he-IL", "fa", "ur", "ps", "sd", "yi"] {
        assert_eq!(Simple::fallback(rtl).direction(), Direction::Rtl, "{rtl}");
    }
    for ltr in ["en", "fr-FR", "zh-TW", "es"] {
        assert_eq!(Simple::fallback(ltr).direction(), Direction::Ltr, "{ltr}");
    }

    let core = Simple::fallback("en-US");
    assert!(!core.add_bundle("@molecule/does-not-exist"));

    // ListKind::Unit plus empty and single-item lists.
    assert_eq!(core.format_list(&[] as &[&str], ListKind::Conjunction), "");
    assert_eq!(core.format_list(&["solo"], ListKind::Disjunction), "solo");
    assert_eq!(
        core.format_list(&["3 ft", "2 in"], ListKind::Unit),
        "3 ft, 2 in"
    );

    // RFC 2822, compact timezone offsets, space separator, and trimmed whitespace parse identically.
    let options = DateTimeOptions {
        date_style: Some(DateStyle::Numeric),
        time_style: Some(TimeStyle::Medium),
        ..Default::default()
    };
    let canonical = core
        .format_date_time("2026-04-25T10:37:42Z", options)
        .unwrap();
    for equivalent in [
        "  2026-04-25T10:37:42Z  ",
        "2026-04-25 10:37:42Z",
        "2026-04-25T12:37:42+0200",
        "Sat, 25 Apr 2026 10:37:42 GMT",
    ] {
        assert_eq!(
            core.format_date_time(equivalent, options).unwrap(),
            canonical,
            "{equivalent}"
        );
    }

    // Out-of-ECMAScript-range timestamps fail with InvalidDate on date and relative formatting.
    assert_eq!(
        core.format_date(8_640_000_000_000_001_i64, DateOptions::default()),
        Err(FormatError::InvalidDate)
    );
    assert_eq!(
        core.format_relative_time_at(8_640_000_000_000_001_i64, 0, None),
        Err(FormatError::InvalidDate)
    );

    // DateOptions { relative: true } delegates to relative formatting.
    let now = chrono::Utc::now().timestamp_millis();
    let rel = core
        .format_date(
            now - 120_000,
            DateOptions {
                relative: true,
                ..DateOptions::default()
            },
        )
        .unwrap();
    assert_eq!(rel, "2 minutes ago");

    // date_interpolation formats calendar dates into Interpolation::Text.
    let rendered = date_interpolation("en-US", "2026-04-25T12:00:00Z").unwrap();
    assert!(matches!(rendered, Interpolation::Text(ref s) if s.contains("2026")));

    // get_plural_form mirrors TS (count, locale) argument order.
    assert_eq!(get_plural_form(1.0, "en"), "one");
    assert_eq!(get_plural_form(11.0, "ar"), "many");
}

#[test]
fn simple_i18n_sanitizes_initial_locales_formats_compound_units_and_negative_currencies() {
    let polluted: Translations = serde_json::from_value(serde_json::json!({
        "ok": "Clean",
        "__proto__": { "leak": "no" },
        "constructor": { "leak": "no" },
        "prototype": { "leak": "no" }
    }))
    .unwrap();
    let provider = Simple::new(
        "en",
        vec![LocaleConfig {
            code: "en".to_owned(),
            name: "English".to_owned(),
            translations: polluted,
            ..LocaleConfig::default()
        }],
    );
    assert!(provider.exists("ok", None));
    assert!(!provider.exists("__proto__.leak", None));
    assert!(!provider.exists("constructor.leak", None));
    assert!(!provider.exists("prototype.leak", None));

    // Empty plural variant falls through to _other (and base key if _other absent).
    provider.add_translations(
        "en",
        messages(&[
            ("msg_one", ""),
            ("msg_other", "{{count}} messages"),
            ("onlybase", "Base {{count}}"),
            ("onlybase_one", ""),
        ]),
        None,
    );
    assert_eq!(
        provider.translate(
            "msg",
            None,
            TranslateOptions {
                count: Some(1.0),
                ..Default::default()
            }
        ),
        "1 messages"
    );
    assert_eq!(
        provider.translate(
            "onlybase",
            None,
            TranslateOptions {
                count: Some(1.0),
                ..Default::default()
            }
        ),
        "Base 1"
    );

    // Compound units outside ICU's pre-baked set fall back cleanly to numerator/denominator.
    for (locale, value, unit, expected) in [
        ("en-US", 42.5, "byte-per-second", "42.5 byte/s"),
        ("en-US", 42.5, "liter-per-hour", "42.5 L/h"),
        ("fr-FR", 42.5, "byte-per-second", "42,5\u{202f}o/s"),
        ("de-DE", 42.5, "byte-per-second", "42,5 Byte/s"),
    ] {
        let p = Simple::new(locale, Vec::new());
        let formatted = p
            .format_number(
                value,
                NumberOptions {
                    style: NumberStyle::Unit(unit.parse().unwrap()),
                    ..NumberOptions::default()
                },
            )
            .unwrap();
        assert_eq!(formatted, expected, "{locale} {unit}");
    }

    // Infix negative currency locales (nl-NL) place the minus sign after the currency symbol.
    let nl = Simple::new("nl-NL", Vec::new());
    assert_eq!(
        nl.format_number(
            -1234.5,
            NumberOptions {
                style: NumberStyle::Currency("EUR".parse().unwrap()),
                ..NumberOptions::default()
            }
        )
        .unwrap(),
        "€\u{a0}-1.234,50"
    );
    // nl-NL unpadded numeric date matches Intl.DateTimeFormat.
    let april5 = chrono::NaiveDate::from_ymd_opt(2026, 4, 5).unwrap();
    assert_eq!(
        format_calendar_date("nl-NL", april5, DateStyle::Numeric).unwrap(),
        "5-4-2026"
    );
}

#[test]
fn core_i18n_registry_convenience_helpers_delegate_to_bonded_and_fallback_providers() {
    use molecule_api_i18n_simple::{
        I18nError, add_locale, add_translations, exists, format_date, format_date_time,
        format_list, format_number, format_relative_time, get_direction, get_locale, get_locales,
        register_locale_module_in, set_locale,
    };

    let registry = Registry::default();
    assert!(!has_provider(&registry));
    assert_eq!(get_locale(&registry).unwrap(), "en");
    assert!(has_provider(&registry));
    assert_eq!(get_direction(&registry).unwrap(), Direction::Ltr);

    register_locale_module_in(
        &registry,
        [
            ("en", messages(&[("hello", "Hello {{ name }}")])),
            ("zhTW", messages(&[("hello", "你好 {{ name }}")])),
        ],
    )
    .unwrap();
    add_locale(
        &registry,
        LocaleConfig {
            code: "ar".into(),
            name: "Arabic".into(),
            direction: Some(Direction::Rtl),
            ..Default::default()
        },
    )
    .unwrap();
    add_translations(&registry, "ar", messages(&[("hello", "مرحبا")]), Some("ui")).unwrap();

    assert_eq!(
        get_locales(&registry)
            .unwrap()
            .into_iter()
            .map(|c| c.code)
            .collect::<Vec<_>>(),
        vec!["en", "zh-TW", "ar"]
    );
    assert_eq!(
        set_locale(&registry, "missing"),
        Err(I18nError::UnknownLocale(
            molecule_api_i18n_simple::UnknownLocale("missing".into())
        ))
    );
    set_locale(&registry, "ar").unwrap();
    assert_eq!(get_locale(&registry).unwrap(), "ar");
    assert_eq!(get_direction(&registry).unwrap(), Direction::Rtl);
    assert!(exists(&registry, "ui.hello", None).unwrap());

    set_locale(&registry, "en").unwrap();
    assert_eq!(
        format_number(&registry, 1234.5, NumberOptions::default()).unwrap(),
        "1,234.5"
    );
    assert_eq!(
        format_number(
            &registry,
            1.0,
            NumberOptions {
                minimum_fraction_digits: Some(5),
                maximum_fraction_digits: Some(2),
                ..Default::default()
            }
        ),
        Err(I18nError::Format(FormatError::FractionDigits))
    );
    assert!(format_date(&registry, "2026-04-25", DateOptions::default()).is_ok());
    assert!(
        format_date_time(
            &registry,
            "2026-04-25T10:37:42Z",
            DateTimeOptions {
                time_style: Some(TimeStyle::Medium),
                ..Default::default()
            }
        )
        .unwrap()
        .contains(":42")
    );
    let now = chrono::Utc::now().timestamp_millis();
    assert_eq!(
        format_relative_time(&registry, now, Some(RelativeUnit::Day)).unwrap(),
        "today"
    );
    assert_eq!(
        format_list(&registry, &["A", "B", "C"], ListKind::Conjunction).unwrap(),
        "A, B, and C"
    );

    // A translation-only provider surfaces LocaleSupportRequired cleanly across helpers.
    struct MinimalTranslator;
    impl Translator for MinimalTranslator {
        fn translate(&self, key: &str, _: Option<&Values>, _: TranslateOptions<'_>) -> String {
            key.to_owned()
        }
    }
    set_provider(&registry, Arc::new(MinimalTranslator)).unwrap();
    assert_eq!(get_locale(&registry), Err(LocaleSupportRequired));
    assert_eq!(
        set_locale(&registry, "en"),
        Err(I18nError::LocaleSupportRequired(LocaleSupportRequired))
    );
    assert_eq!(
        format_number(&registry, 1.0, NumberOptions::default()),
        Err(I18nError::LocaleSupportRequired(LocaleSupportRequired))
    );
}

#[test]
fn simple_i18n_factory_and_typed_relative_time_values_cover_bond_contract() {
    use molecule_api_i18n_simple::create_simple_i18n_provider;

    let provider = create_simple_i18n_provider(
        "fr",
        vec![LocaleConfig {
            code: "fr".into(),
            name: "French".into(),
            direction: Some(Direction::Ltr),
            translations: messages(&[
                ("item_one", "{{count}} article"),
                ("item_other", "{{count}} articles"),
            ]),
            ..Default::default()
        }],
    );
    assert_eq!(provider.locale(), "fr");
    assert_eq!(
        provider.translate(
            "item",
            None,
            TranslateOptions {
                count: Some(1.0),
                ..Default::default()
            }
        ),
        "1 article"
    );
    assert_eq!(
        provider.translate(
            "item",
            None,
            TranslateOptions {
                count: Some(2.0),
                ..Default::default()
            }
        ),
        "2 articles"
    );

    // Typed relative time helper accepts DateTime<Utc>, epoch millis, and ISO strings.
    let now = chrono::Utc::now();
    assert_eq!(
        provider
            .format_relative_time_value(now, Some(RelativeUnit::Day))
            .unwrap(),
        "aujourd’hui"
    );
    assert_eq!(
        provider.format_relative_time_value("not-a-date", None),
        Err(FormatError::InvalidDate)
    );
}
