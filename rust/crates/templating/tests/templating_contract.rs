use std::{error::Error as _, path::Path, process::Command, sync::Arc};

use molecule_api::{
    bond::{MissingBond, Registry},
    i18n::{I18N, TranslateOptions, Translator, Values},
    templating::{
        RenderOptions, TEMPLATING, TemplateClient, TemplateClientError, TemplateConfig,
        TemplateData, TemplateError, TemplateProvider, provider,
    },
};
use molecule_api_templating_providers::{Templates, ValidationLevel};
use serde_json::{Value, json};

#[test]
fn template_client_localizes_missing_configuration_and_resolves_the_current_provider() {
    struct FixtureLocale;
    impl Translator for FixtureLocale {
        fn translate(&self, key: &str, _: Option<&Values>, _: TranslateOptions<'_>) -> String {
            format!("rust-{key}")
        }
    }

    let registry = Registry::default();
    let client = TemplateClient::new(&registry);
    assert!(!client.has_provider());
    let absent = client.compile("rust-template").unwrap_err();
    assert_eq!(
        absent.to_string(),
        "Template provider not configured. Call setProvider() first."
    );
    assert!(
        absent
            .source()
            .unwrap()
            .downcast_ref::<MissingBond>()
            .is_some()
    );

    registry.bond(I18N, Arc::new(FixtureLocale));
    assert_eq!(
        client
            .register_partial("rust-line", "template")
            .unwrap_err()
            .to_string(),
        "rust-templating.error.noProvider"
    );
    client.set_provider(Arc::new(Templates::handlebars(true)));
    assert!(client.has_provider());
    client
        .register_helper("label", Arc::new(|_| "rust-live".to_owned()))
        .unwrap();
    client.register_partial("line", "{{label name}}").unwrap();
    let source = "{{> line}} {{name}}";
    let compiled = client.compile(source).unwrap();
    let data = TemplateData::from_iter([("name".to_owned(), json!("<fixture>"))]);
    assert_eq!(
        client.render_compiled(&compiled, &data).unwrap(),
        "rust-live &lt;fixture&gt;"
    );
    assert_eq!(
        client
            .render(source, &data, &RenderOptions::default())
            .unwrap(),
        "rust-live &lt;fixture&gt;"
    );

    client.set_provider(Arc::new(Templates::handlebars(false)));
    assert!(matches!(
        client.render_compiled(&compiled, &data),
        Err(TemplateClientError::Provider(
            TemplateError::MismatchedProvider
        ))
    ));
    assert_eq!(
        client
            .render("{{name}}", &data, &RenderOptions::default())
            .unwrap(),
        "<fixture>"
    );
    assert!(!TemplateClient::new(&Registry::default()).has_provider());

    let config = json!({"templateDir":"rust-templates","fileExtension":".hbs"});
    let decoded = serde_json::from_value::<TemplateConfig>(config.clone()).unwrap();
    assert_eq!(serde_json::to_value(decoded).unwrap(), config);
}

#[test]
fn handlebars_scopes_helpers_partials_and_provider_compiled_templates() {
    let handlebars = Arc::new(Templates::handlebars(true));
    let registry = Registry::default();
    assert!(provider(&registry).is_err());
    registry.bond(TEMPLATING, handlebars.clone());
    registry.bond_named(TEMPLATING, "handlebars", handlebars.clone());
    let templates = provider(&registry).unwrap();
    assert!(Arc::ptr_eq(
        &templates,
        &registry.require_named(TEMPLATING, "handlebars").unwrap()
    ));
    templates
        .register_helper(
            "upper",
            Arc::new(|args: &[Value]| {
                args.first()
                    .and_then(Value::as_str)
                    .unwrap_or_default()
                    .to_uppercase()
            }),
        )
        .unwrap();
    templates
        .register_partial("line", "{{upper name}}")
        .unwrap();
    let data = TemplateData::from_iter([
        ("name".to_owned(), json!("<rust>")),
        ("items".to_owned(), json!(["rust-a", "rust-b"])),
    ]);
    let source = "{{> line}} {{#each items}}{{this}}{{#unless @last}}, {{/unless}}{{/each}}";
    let compiled = templates.compile(source).unwrap();
    assert!(compiled.id().starts_with("hbs-"));
    assert_eq!(compiled.source(), source);
    assert_eq!(
        templates.render_compiled(&compiled, &data).unwrap(),
        "&lt;RUST&gt; rust-a, rust-b"
    );
    assert_eq!(
        templates
            .render(source, &data, &RenderOptions::default())
            .unwrap(),
        "&lt;RUST&gt; rust-a, rust-b"
    );

    let mut options = RenderOptions {
        escape: Some(false),
        ..RenderOptions::default()
    };
    options
        .helpers
        .insert("upper".to_owned(), Arc::new(|_| "rust-per-call".to_owned()));
    options
        .partials
        .insert("line".to_owned(), "{{upper name}} {{name}}".to_owned());
    assert_eq!(
        templates.render(source, &data, &options).unwrap(),
        "rust-per-call <rust> rust-a, rust-b"
    );
    assert_eq!(
        templates.render_compiled(&compiled, &data).unwrap(),
        "&lt;RUST&gt; rust-a, rust-b"
    );

    let other_instance = Templates::handlebars(true);
    assert_eq!(
        other_instance.render_compiled(&compiled, &data),
        Err(TemplateError::MismatchedProvider)
    );
    assert_eq!(
        templates.compile("{{#if missing}}invalid").unwrap_err(),
        TemplateError::Invalid
    );
    assert!(!format!("{compiled:?}").contains(source));
}

fn configured_handlebars_results() -> Value {
    let mut options = RenderOptions {
        escape: Some(false),
        ..RenderOptions::default()
    };
    options.helpers.insert(
        "label".into(),
        Arc::new(|args| format!("rust-{}", args[0].as_str().unwrap())),
    );
    options
        .partials
        .insert("row".into(), "{{label title}}/{{title}}".into());
    let provider = Templates::handlebars_with_options(&options).unwrap();
    let data = serde_json::from_value(json!({
        "title": "<>&\"'`=/", "items": ["a", "b"], "selected": "row"
    }))
    .unwrap();
    let source = "{{> row}} {{#each items}}{{this}}{{#unless @last}},{{/unless}}{{/each}}";
    let dynamic = "{{> (lookup this \"selected\")}}";
    let compiled = provider.compile(source).unwrap();
    let default = provider
        .render(source, &data, &RenderOptions::default())
        .unwrap();
    let mut overrides = RenderOptions {
        escape: Some(true),
        ..RenderOptions::default()
    };
    overrides
        .helpers
        .insert("label".into(), Arc::new(|_| "temporary&".into()));
    overrides
        .partials
        .insert("row".into(), "{{label title}}/{{title}}".into());
    let escaped = provider.render(source, &data, &overrides).unwrap();
    let compiled_before_update = provider.render_compiled(&compiled, &data).unwrap();
    let dynamic_compiled = provider.compile(dynamic).unwrap();
    let dynamic_before_update = provider.render_compiled(&dynamic_compiled, &data).unwrap();
    let dynamic_override = provider
        .render(
            dynamic,
            &data,
            &RenderOptions {
                partials: [("row".to_owned(), "per render".to_owned())].into(),
                ..Default::default()
            },
        )
        .unwrap();
    provider
        .register_partial("row", "replacement {{title}}")
        .unwrap();
    provider
        .register_partial("layout", "<section>{{> @partial-block}}</section>")
        .unwrap();
    let inline = "{{#*inline \"row\"}}inline {{title}}{{/inline}}{{> row}}";
    let inline_layout = provider
        .compile("{{#*inline \"scoped\"}}<b>{{title}}</b>{{/inline}}{{#> layout}}{{> scoped}}{{/layout}}")
        .unwrap();
    json!({
        "default": default,
        "escaped": escaped,
        "compiledBeforeUpdate": compiled_before_update,
        "compiledAfterUpdate": provider.render_compiled(&compiled, &data).unwrap(),
        "compiledSource": compiled.source(),
        "compiledIdsUnique": compiled.id() != provider.compile(source).unwrap().id(),
        "dynamicBeforeUpdate": dynamic_before_update,
        "dynamicOverride": dynamic_override,
        "dynamicAfterUpdate": provider.render_compiled(&dynamic_compiled, &data).unwrap(),
        "inline": provider.render(inline, &data, &RenderOptions { escape: Some(true), ..Default::default() }).unwrap(),
        "inlineLayout": provider.render_compiled(&inline_layout, &data).unwrap(),
    })
}

#[test]
fn handlebars_initial_bindings_and_escape_options_preserve_compiled_templates() {
    let results = configured_handlebars_results();
    assert_eq!(results["default"], "rust-<>&\"'`=//<>&\"'`=/ a,b");
    assert_eq!(
        results["escaped"],
        "temporary&amp;/&lt;&gt;&amp;&quot;&#x27;&#x60;&#x3D;/ a,b"
    );
    assert_eq!(results["compiledBeforeUpdate"], results["default"]);
    assert_eq!(results["compiledAfterUpdate"], "replacement <>&\"'`=/ a,b");
    assert_eq!(results["compiledIdsUnique"], true);
    assert_eq!(results["dynamicBeforeUpdate"], "rust-<>&\"'`=//<>&\"'`=/");
    assert_eq!(results["dynamicOverride"], "per render");
    assert_eq!(results["dynamicAfterUpdate"], "replacement <>&\"'`=/");
    assert_eq!(
        results["inline"],
        "inline &lt;&gt;&amp;&quot;&#x27;&#x60;&#x3D;/"
    );
    assert_eq!(
        results["inlineLayout"],
        "<section><b><>&\"'`=/</b></section>"
    );
}

#[test]
fn inline_partial_recursion_stops_before_rendering() {
    let provider = Templates::handlebars(true);
    provider.register_partial("row", "{{> other}}").unwrap();
    let source = "{{#*inline \"other\"}}{{> row}}{{/inline}}{{> other}}";
    assert_eq!(
        provider.render(source, &TemplateData::new(), &RenderOptions::default()),
        Err(TemplateError::TooLarge)
    );
}

#[test]
fn dynamic_partial_selection_checks_all_registered_render_branches() {
    let provider = Templates::handlebars(true);
    provider.register_partial("row", "rendered row").unwrap();
    provider
        .register_partial("fallback", "{{> fallback}}")
        .unwrap();
    let data = serde_json::from_value(json!({"selected": "row"})).unwrap();
    let source = "{{> (lookup this \"selected\")}}";
    assert_eq!(
        provider.render(source, &data, &RenderOptions::default()),
        Err(TemplateError::TooLarge)
    );
    provider.register_partial("fallback", "other row").unwrap();
    assert_eq!(
        provider
            .render(source, &data, &RenderOptions::default())
            .unwrap(),
        "rendered row"
    );
}

#[test]
#[ignore = "requires installing the exact published Handlebars provider"]
fn handlebars_matches_published_provider_for_config_and_rendering() {
    let reference = std::env::var_os("MOLECULE_TEST_HANDLEBARS_JS_MODULE")
        .expect("set MOLECULE_TEST_HANDLEBARS_JS_MODULE to the pinned package entry");
    let fixture = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/handlebars-reference.mjs");
    let output = Command::new("node")
        .env_clear()
        .env("PATH", std::env::var_os("PATH").unwrap())
        .arg(fixture)
        .arg(reference)
        .output()
        .unwrap();
    assert!(output.status.success(), "published fixture failed");
    assert_eq!(
        configured_handlebars_results(),
        serde_json::from_slice::<Value>(&output.stdout).unwrap()
    );
}

#[test]
fn mjml_renders_dynamic_responsive_content_with_no_include_loader() {
    let provider = Templates::mjml(ValidationLevel::Strict);
    let source = concat!(
        "<mjml><mj-body><mj-section><mj-column><mj-text>",
        "Hello {{recipient}}!",
        "</mj-text></mj-column></mj-section></mj-body></mjml>",
    );
    let data = TemplateData::from_iter([("recipient".to_owned(), json!("<rust-test>"))]);
    let rendered = provider
        .render(source, &data, &RenderOptions::default())
        .unwrap();
    assert!(rendered.contains("Hello &lt;rust-test&gt;!"));
    assert!(rendered.contains("multipart") || rendered.contains("@media"));
    let compiled = provider.compile(source).unwrap();
    assert!(compiled.id().starts_with("mjml-"));
    assert_eq!(
        provider.render_compiled(&compiled, &data).unwrap(),
        rendered
    );
    assert_eq!(provider.render(
        "<mjml><mj-body><mj-include path=\"https://example.invalid/rust-template.mjml\" /></mj-body></mjml>",
        &data,
        &RenderOptions::default(),
    ), Err(TemplateError::Invalid));
}

#[test]
#[ignore = "requires installing the exact published MJML provider"]
fn mjml_matches_published_constructor_bindings_and_compiled_validation() {
    let source = concat!(
        "<mjml><mj-body><mj-section><mj-column><mj-text>{{> notice}}</mj-text>",
        "<mj-button href=\"{{link}}\">Open fixture</mj-button>",
        "</mj-column></mj-section></mj-body></mjml>",
    );
    let warned = source.replacen(
        "<mjml>",
        "<mjml><mj-head><mj-breakpoint width=\"480px\" rust-extra=\"ignored\" /></mj-head>",
        1,
    );
    let data: TemplateData = serde_json::from_value(json!({
        "recipient":"<strong>Rust</strong>", "link":"https://example.invalid/rust-action",
    }))
    .unwrap();
    let markers = [
        "rust-shared &lt;strong&gt;Rust&lt;/strong&gt;",
        "rust-local <strong>Rust</strong>",
        "href=\"https://example.invalid/rust-action\"",
        "Open fixture",
        "@media",
    ];
    let project = |html: &str| markers.map(|marker| html.contains(marker));
    let partials = [("notice".to_owned(), "{{badge}} {{recipient}}".to_owned())].into();
    let mut options = RenderOptions {
        partials,
        ..Default::default()
    };
    options
        .helpers
        .insert("badge".into(), Arc::new(|_| "rust-shared".into()));
    let provider = Templates::mjml_with_options(ValidationLevel::Strict, &options).unwrap();
    options.escape = Some(false);
    options
        .helpers
        .insert("badge".into(), Arc::new(|_| "rust-local".into()));
    let render =
        |options: &RenderOptions| project(&provider.render(source, &data, options).unwrap());
    let defaults = RenderOptions::default();
    let baseline = render(&defaults);
    let local = render(&options);
    let compiled = provider.compile(&warned).unwrap();
    assert_eq!(baseline, [true, false, true, true, true]);
    assert_eq!(local, [false, true, true, true, true]);
    let native = json!({
        "baseline": baseline,
        "local": local,
        "afterLocal": render(&defaults),
        "compiled": project(&provider.render_compiled(&compiled, &data).unwrap()),
        "compiledId": compiled.id().starts_with("mjml-"),
        "rejected": matches!(provider.render(&warned, &data, &defaults), Err(TemplateError::Invalid)),
    });
    let reference = std::env::var_os("MOLECULE_TEST_MJML_JS_MODULE").unwrap();
    let output = Command::new("node")
        .env_clear()
        .env("PATH", std::env::var_os("PATH").unwrap())
        .arg(Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/mjml-reference.mjs"))
        .arg(reference)
        .arg(
            json!({ "source": source, "warned": warned, "data": data, "markers": markers })
                .to_string(),
        )
        .output()
        .unwrap();
    assert!(output.status.success(), "published MJML fixture failed");
    assert_eq!(
        native,
        serde_json::from_slice::<Value>(&output.stdout).unwrap()
    );
}

#[test]
fn templates_limit_source_and_streamed_html_output() {
    let provider = Templates::handlebars(true);
    assert_eq!(
        provider.compile(&"x".repeat(1024 * 1024 + 1)).unwrap_err(),
        TemplateError::TooLarge
    );
    let data = TemplateData::from_iter([("value".to_owned(), json!("x".repeat(1024 * 1024)))]);
    assert_eq!(
        provider.render(&"{{value}}".repeat(9), &data, &RenderOptions::default(),),
        Err(TemplateError::TooLarge)
    );
}

#[test]
fn cyclic_partials_stop_before_rendering() {
    let provider = Templates::handlebars(true);
    provider.register_partial("first", "{{> second}}").unwrap();
    provider.register_partial("second", "{{> first}}").unwrap();
    assert_eq!(
        provider.render(
            "{{> first}}",
            &TemplateData::new(),
            &RenderOptions::default()
        ),
        Err(TemplateError::TooLarge)
    );
    provider
        .register_partial("layout", "Layout {{> @partial-block}}")
        .unwrap();
    assert_eq!(
        provider.render(
            "{{#> layout}}{{> first}}{{/layout}}",
            &TemplateData::new(),
            &RenderOptions::default(),
        ),
        Err(TemplateError::TooLarge)
    );
}
