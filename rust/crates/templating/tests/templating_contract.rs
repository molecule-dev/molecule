use std::{error::Error as _, sync::Arc};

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
}
