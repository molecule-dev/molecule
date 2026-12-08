use std::process::Command;
use std::sync::{Arc, Mutex};

use molecule_api::{
    bond::Registry,
    email::{Address, EMAILS, EmailTransport, Message, Recipients, SendFuture, SendResult},
    i18n::{I18N, Translation, Translations},
};
use molecule_api_email_templates::{
    Error, PAYMENT_FAILED, SUBSCRIPTION_RENEWED, SUBSCRIPTION_STARTED, SendOptions, Template,
    Templates, TypedVariables, Variable, defaults, render,
};
use molecule_api_i18n_simple::{LocaleConfig, Simple};
use serde_json::json;

fn template(key: &str, subject: &str, text: &str, html: Option<&str>) -> Template {
    Template {
        key: key.into(),
        subject_key: format!("{key}.subject"),
        default_subject: subject.into(),
        text_key: format!("{key}.text"),
        default_text: text.into(),
        html_key: html.map(|_| format!("{key}.html")),
        default_html: html.map(str::to_owned),
        variables: None,
    }
}

#[test]
fn templates_resolve_builtin_and_scoped_override_order() {
    let templates = Templates::default();
    let other = Templates::default();
    assert_eq!(defaults().len(), 6);
    assert_eq!(
        defaults().keys().map(String::as_str).collect::<Vec<_>>(),
        [
            SUBSCRIPTION_STARTED,
            SUBSCRIPTION_RENEWED,
            "subscription.canceled",
            PAYMENT_FAILED,
            "subscription.usageLimitWarning",
            "subscription.trialEnding",
        ]
    );
    templates.register_many([
        template("rust-custom", "Custom", "text", None),
        template(SUBSCRIPTION_RENEWED, "Override", "text", None),
    ]);
    templates.register(template("rust-custom", "Replaced", "text", None));
    let listed = templates.list();
    assert_eq!(listed.len(), 7);
    assert_eq!(listed[0].key, "rust-custom");
    assert_eq!(listed[0].default_subject, "Replaced");
    assert_eq!(listed[1].key, SUBSCRIPTION_RENEWED);
    assert_eq!(listed[1].default_subject, "Override");
    assert_eq!(listed[2].key, SUBSCRIPTION_STARTED);
    assert_eq!(other.list()[0].key, SUBSCRIPTION_STARTED);
    templates.clear();
    assert!(templates.get("rust-custom").is_none());
    assert_eq!(templates.list().len(), 6);
}

#[test]
fn templates_localize_text_and_escape_values_in_their_html_context() {
    let registry = Registry::default();
    let dictionaries = Simple::new(
        "en",
        vec![LocaleConfig {
            code: "fr".into(),
            name: "Français".into(),
            translations: Translations::from([(
                "rust-sample.subject".into(),
                Translation::Text("Bonjour {{name}}".into()),
            )]),
            ..LocaleConfig::default()
        }],
    );
    registry.bond(I18N, Arc::new(dictionaries));
    let value = template(
        "rust-sample",
        "Hello {{name}}",
        "Hi {{name}}. {{amount}}. {{missing}}",
        Some(concat!(
            "<p>{{name}}</p><a href=\"{{url}}\">Manage</a>",
            "<a href=/search?q={{search}}>Search</a><p style=\"{{format}}\">Hello</p>",
            "<style>{{format}}</style><!-- {{name}} --><a title=\"before > {{name}}\">Details</a>"
        )),
    );
    let variables = json!({
        "name": "<Rust & {{literal}}>",
        "amount": 12,
        "url": "https://example.test/path?a=1&b=2",
        "search": "two words",
        "format": "rust-only",
    });
    let result = render(
        &registry,
        &value,
        variables.as_object().unwrap(),
        Some("fr"),
    );
    assert_eq!(result.subject, "Bonjour <Rust & {{literal}}>");
    assert_eq!(result.text, "Hi <Rust & {{literal}}>. 12. ");
    assert_eq!(
        result.html.unwrap(),
        concat!(
            "<p>&lt;Rust &amp; {{literal}}&gt;</p>",
            "<a href=\"https://example.test/path?a=1&amp;b=2\">Manage</a>",
            "<a href=/search?q=two&#32;words>Search</a><p style=\"\">Hello</p>",
            "<style></style><!--  --><a title=\"before > &lt;Rust &amp; {{literal}}&gt;\">Details</a>"
        )
    );
    let links = template(
        "rust-address",
        " subject ",
        " text ",
        Some("<a href=\"{{prefix}}{{rest}}\">Link</a><img src={{unavailable}}><p>{{object}}</p>"),
    );
    let values = json!({
        "prefix":"internal",
        "rest":":details",
        "unavailable": "private:asset",
        "object": {"ok":true}
    });
    let html = render(&registry, &links, values.as_object().unwrap(), None)
        .html
        .unwrap();
    assert_eq!(
        html,
        "<a href=\"##\">Link</a><img src=#><p>{&quot;ok&quot;:true}</p>"
    );
}

#[test]
fn typed_template_dates_and_numbers_match_the_typescript_formatter() {
    let registry = Registry::default();
    let date = chrono::NaiveDate::from_ymd_opt(2026, 4, 25).unwrap();
    let node = Command::new("node").args([
        "-e",
        "process.stdout.write(JSON.stringify([new Date(2026,3,25,12).toLocaleDateString(),String(-0),String(1e21),String(1e-7)]))",
    ]).output().unwrap();
    assert!(node.status.success());
    let expected: [String; 4] = serde_json::from_slice(&node.stdout).unwrap();
    let variables = TypedVariables::from([
        ("when".into(), Variable::from(date)),
        ("zero".into(), Variable::from(json!(-0.0))),
        ("large".into(), Variable::from(json!(1e21))),
        ("small".into(), Variable::from(json!(1e-7))),
    ]);
    let mut value = template(
        "rust-date",
        "{{when}} {{zero}}",
        "{{large}} {{small}}",
        Some("<p>{{when}}</p>"),
    );
    let result = render(&registry, &value, &variables, Some("fr"));
    assert_eq!(result.subject, format!("{} {}", expected[0], expected[1]));
    assert_eq!(result.text, format!("{} {}", expected[2], expected[3]));
    assert_eq!(
        result.html.as_deref(),
        Some(format!("<p>{}</p>", expected[0]).as_str())
    );
    value.html_key = Some(String::new());
    assert!(render(&registry, &value, &variables, None).html.is_none());
}

#[derive(Default)]
struct Capture(Mutex<Vec<Message>>);

impl EmailTransport for Capture {
    fn send_mail(&self, message: Message) -> SendFuture<'_> {
        Box::pin(async move {
            let accepted = message
                .to
                .as_slice()
                .iter()
                .map(|address| address.as_str().to_owned())
                .collect();
            self.0.lock().unwrap().push(message);
            Ok(SendResult {
                accepted,
                rejected: Vec::new(),
                message_id: Some("rust-mail-fixture".into()),
                response: None,
            })
        })
    }
}

fn options() -> SendOptions {
    SendOptions {
        from: Address::Plain("rust-sender@example.test".into()),
        to: Recipients::One(Address::Plain("rust-recipient@example.test".into())),
        cc: Some(Recipients::One(Address::Plain(
            "rust-cc@example.test".into(),
        ))),
        bcc: Some(Recipients::One(Address::Plain(
            "rust-bcc@example.test".into(),
        ))),
        reply_to: Some(Address::Plain("rust-reply@example.test".into())),
        variables: Default::default(),
        locale: None,
    }
}

#[tokio::test]
async fn templates_send_rendered_fields_with_bonded_transport_signature() {
    let registry = Registry::default();
    let templates = Templates::default();
    assert!(
        matches!(templates.send(&registry, "rust-missing", options()).await,
            Err(Error::UnknownTemplate(message)) if message == "sendTemplate: no template registered with key \"rust-missing\"."
        )
    );
    assert!(matches!(
        templates
            .send(&registry, SUBSCRIPTION_STARTED, options())
            .await,
        Err(Error::MissingTransport(_))
    ));
    let capture = Arc::new(Capture::default());
    registry.bond(EMAILS, capture.clone());
    templates.register(template("rust-test", "Testing", "Plain", None));
    let result = templates
        .send(&registry, "rust-test", options())
        .await
        .unwrap();
    assert_eq!(result.accepted, ["rust-recipient@example.test"]);
    let messages = capture.0.lock().unwrap();
    let delivered = &messages[0];
    assert_eq!(delivered.subject, "Testing");
    assert_eq!(delivered.text.as_deref(), Some("Plain"));
    assert!(delivered.html.is_none());
    assert_eq!(delivered.subject_key.as_deref(), Some("rust-test.subject"));
    assert_eq!(delivered.text_key.as_deref(), Some("rust-test.text"));
    assert!(delivered.html_key.is_none());
    assert_eq!(
        delivered.cc.as_ref().unwrap().as_slice()[0].as_str(),
        "rust-cc@example.test"
    );
    assert_eq!(
        delivered.bcc.as_ref().unwrap().as_slice()[0].as_str(),
        "rust-bcc@example.test"
    );
    assert_eq!(
        delivered.reply_to.as_ref().unwrap().as_str(),
        "rust-reply@example.test"
    );
}
