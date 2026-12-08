//! Application-scoped transactional email templates and locale-aware delivery.

mod render;

use std::{
    fmt,
    sync::{LazyLock, RwLock},
};

use indexmap::IndexMap;
use molecule_api::{
    bond::{MissingBond, Registry},
    email::{Address, EMAILS, EmailError, Message, Recipients, SendResult},
    i18n::{Interpolation, TranslateOptions, Values, translate},
};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

pub use render::render;

/// Types of transactional email distributed with Molecule.
pub const SUBSCRIPTION_STARTED: &str = "subscription.started";
pub const SUBSCRIPTION_RENEWED: &str = "subscription.renewed";
pub const SUBSCRIPTION_CANCELED: &str = "subscription.canceled";
pub const PAYMENT_FAILED: &str = "subscription.paymentFailed";
pub const USAGE_LIMIT_WARNING: &str = "subscription.usageLimitWarning";
pub const TRIAL_ENDING: &str = "subscription.trialEnding";

/// Translation keys and English fallbacks for a transactional message.
#[derive(Clone, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Template {
    pub key: String,
    pub subject_key: String,
    pub default_subject: String,
    pub text_key: String,
    pub default_text: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub html_key: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub default_html: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub variables: Option<Vec<String>>,
}

static DEFAULTS: LazyLock<IndexMap<String, Template>> = LazyLock::new(|| {
    molecule_api_catalogs::email_defaults()
        .templates
        .iter()
        .map(|(key, value)| {
            let template = serde_json::from_value(value.clone())
                .expect("the synced email catalog must contain typed defaults");
            (key.clone(), template)
        })
        .collect()
});

/// Transactional defaults in their TypeScript declaration order.
pub fn defaults() -> &'static IndexMap<String, Template> {
    &DEFAULTS
}

pub type Variables = Map<String, Value>;

#[derive(Eq, PartialEq, Serialize)]
pub struct Rendered {
    pub subject: String,
    pub text: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub html: Option<String>,
}

/// Per-application template overrides and transactional delivery.
#[derive(Default)]
pub struct Templates(RwLock<IndexMap<String, Template>>);

impl Templates {
    pub fn register(&self, template: Template) {
        self.register_many([template]);
    }

    pub fn register_many(&self, templates: impl IntoIterator<Item = Template>) {
        let mut overrides = self
            .0
            .write()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        for template in templates {
            overrides.insert(template.key.clone(), template);
        }
    }

    pub fn get(&self, key: &str) -> Option<Template> {
        self.0
            .read()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .get(key)
            .or_else(|| defaults().get(key))
            .cloned()
    }

    pub fn clear(&self) {
        self.0
            .write()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .clear();
    }

    pub fn list(&self) -> Vec<Template> {
        let overrides = self
            .0
            .read()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        overrides
            .values()
            .chain(
                defaults().iter().filter_map(|(key, template)| {
                    (!overrides.contains_key(key)).then_some(template)
                }),
            )
            .cloned()
            .collect()
    }

    pub async fn send(
        &self,
        registry: &Registry,
        key: &str,
        options: SendOptions,
    ) -> Result<SendResult, Error> {
        let template = self.get(key).ok_or_else(|| {
            let values = Values::from([("key".to_owned(), Interpolation::Text(key.to_owned()))]);
            Error::UnknownTemplate(translate(
                registry,
                "emailTemplates.error.unknownTemplate",
                Some(&values),
                TranslateOptions {
                    default_value: Some(
                        "sendTemplate: no template registered with key \"{{key}}\".",
                    ),
                    locale: options.locale.as_deref(),
                    ..TranslateOptions::default()
                },
            ))
        })?;
        let result = render(
            registry,
            &template,
            &options.variables,
            options.locale.as_deref(),
        );
        let transport = registry.require(EMAILS).map_err(Error::MissingTransport)?;
        transport
            .send_mail(Message {
                from: options.from,
                to: options.to,
                cc: options.cc,
                bcc: options.bcc,
                reply_to: options.reply_to,
                subject: result.subject,
                text: Some(result.text),
                html: result.html,
                attachments: Vec::new(),
                subject_key: Some(template.subject_key),
                text_key: Some(template.text_key),
                html_key: template.html_key,
            })
            .await
            .map_err(Error::Delivery)
    }
}

pub struct SendOptions {
    pub from: Address,
    pub to: Recipients,
    pub cc: Option<Recipients>,
    pub bcc: Option<Recipients>,
    pub reply_to: Option<Address>,
    pub variables: Variables,
    pub locale: Option<String>,
}

#[derive(Debug)]
pub enum Error {
    UnknownTemplate(String),
    MissingTransport(MissingBond),
    Delivery(EmailError),
}

impl fmt::Display for Error {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::UnknownTemplate(message) => formatter.write_str(message),
            Self::MissingTransport(error) => error.fmt(formatter),
            Self::Delivery(error) => error.fmt(formatter),
        }
    }
}

impl std::error::Error for Error {}
