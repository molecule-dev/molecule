use std::{fmt, sync::Arc};

use http::HeaderMap;

use super::{
    EMAILS_INBOUND, InboundEmail, InboundEmailProvider, InboundError, Payload, Reply, ReplyResult,
    provider,
};
use crate::{
    bond::{AlreadyBonded, MissingBond, Registry},
    i18n::{TranslateOptions, translate},
};

/// Webhook receipt and threaded replies through one application's inbound email provider.
pub struct InboundEmailClient<'a>(&'a Registry);

impl<'a> InboundEmailClient<'a> {
    pub fn new(registry: &'a Registry) -> Self {
        registry.expect_bond(EMAILS_INBOUND);
        Self(registry)
    }

    pub fn set_provider(
        &self,
        provider: Arc<dyn InboundEmailProvider>,
    ) -> Result<(), AlreadyBonded> {
        self.0.register(EMAILS_INBOUND, provider).map(|_| ())
    }

    pub fn has_provider(&self) -> bool {
        self.0.is_bonded(EMAILS_INBOUND)
    }

    pub fn provider(&self) -> Result<Arc<dyn InboundEmailProvider>, InboundEmailClientError> {
        provider(self.0).map_err(|source| InboundEmailClientError::NotConfigured {
            source,
            message: self.message(
                "emailsInbound.error.noProvider",
                "Inbound-emails provider not configured. Bond one first using bond('emails-inbound', provider).",
            ),
        })
    }

    /// Authenticate the raw webhook before attempting to parse it.
    pub async fn receive(
        &self,
        headers: &HeaderMap,
        body: &[u8],
    ) -> Result<InboundEmail, InboundEmailClientError> {
        Ok(self.provider()?.receive(headers, body).await?)
    }

    pub async fn verify_signature(
        &self,
        headers: &HeaderMap,
        body: &[u8],
    ) -> Result<bool, InboundEmailClientError> {
        Ok(self.provider()?.verify_signature(headers, body).await?)
    }

    /// Parse a payload after the caller has validated the webhook signature.
    pub async fn parse_webhook_payload(
        &self,
        headers: &HeaderMap,
        body: Payload<'_>,
    ) -> Result<InboundEmail, InboundEmailClientError> {
        Ok(self.provider()?.parse_webhook(headers, body).await?)
    }

    pub fn supports_reply(&self) -> Result<bool, InboundEmailClientError> {
        Ok(self.provider()?.supports_reply())
    }

    pub async fn reply_to(
        &self,
        email: &InboundEmail,
        reply: Reply,
    ) -> Result<ReplyResult, InboundEmailClientError> {
        let provider = self.provider()?;
        if !provider.supports_reply() {
            return Err(InboundEmailClientError::ReplyNotSupported(self.message(
                "emailsInbound.error.replyNotSupported",
                "Bonded inbound-emails provider does not support reply dispatch. Use the outbound @molecule/api-emails bond instead.",
            )));
        }
        Ok(provider.reply_to(email, reply).await?)
    }

    fn message(&self, key: &str, fallback: &str) -> String {
        translate(
            self.0,
            key,
            None,
            TranslateOptions {
                default_value: Some(fallback),
                ..TranslateOptions::default()
            },
        )
    }
}

#[derive(Debug)]
pub enum InboundEmailClientError {
    NotConfigured {
        source: MissingBond,
        message: String,
    },
    ReplyNotSupported(String),
    Provider(InboundError),
}

impl From<InboundError> for InboundEmailClientError {
    fn from(error: InboundError) -> Self {
        Self::Provider(error)
    }
}

impl fmt::Display for InboundEmailClientError {
    fn fmt(&self, output: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::NotConfigured { message, .. } | Self::ReplyNotSupported(message) => {
                output.write_str(message)
            }
            Self::Provider(source) => source.fmt(output),
        }
    }
}

impl std::error::Error for InboundEmailClientError {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        match self {
            Self::NotConfigured { source, .. } => Some(source),
            Self::Provider(source) => Some(source),
            Self::ReplyNotSupported(_) => None,
        }
    }
}
