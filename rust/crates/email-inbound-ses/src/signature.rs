use std::{
    fmt::Write as _,
    sync::{LazyLock, Mutex},
    time::{Duration, Instant},
};

use indexmap::IndexMap;
use molecule_api::email_inbound::{InboundError, Result};
use openssl::{asn1::Asn1Time, hash::MessageDigest, pkey::Id, sign, x509::X509};
use regex_lite::Regex;
use reqwest::{Client, redirect};
use url::Url;

use crate::notification::{Notification, NotificationKind, decode_base64};

const CERTIFICATE_TIMEOUT: Duration = Duration::from_secs(5);
const CERTIFICATE_TTL: Duration = Duration::from_secs(3600);
const MAX_CERTIFICATE_BYTES: usize = 16 * 1024;
const MAX_CACHED_CERTIFICATES: usize = 32;

static CERTIFICATE_HOST: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^sns[.][a-z]{2}(?:-gov)?-[a-z]+-[0-9][.]amazonaws[.]com(?:[.]cn)?$")
        .expect("constant SNS certificate host pattern")
});

#[derive(Default)]
pub struct PublisherPin {
    pub topic_arn: Option<String>,
    pub account_id: Option<String>,
}

impl PublisherPin {
    fn normalized(self) -> Self {
        let clean = |value: Option<String>| {
            value
                .map(|raw| raw.trim().to_owned())
                .filter(|trimmed| !trimmed.is_empty())
        };
        Self {
            topic_arn: clean(self.topic_arn),
            account_id: clean(self.account_id),
        }
    }

    fn validate(&self) -> Result<()> {
        if self
            .topic_arn
            .as_deref()
            .is_some_and(|arn| topic_account(arn).is_none())
            || self
                .account_id
                .as_deref()
                .is_some_and(|id| !is_account_id(id))
        {
            return Err(InboundError::NotConfigured);
        }
        Ok(())
    }

    fn allows(&self, topic: Option<&str>) -> Result<bool> {
        if self.topic_arn.is_none() && self.account_id.is_none() {
            return Err(InboundError::NotConfigured);
        }
        Ok(topic.is_some_and(|topic| {
            self.topic_arn.as_deref() == Some(topic)
                || self
                    .account_id
                    .as_deref()
                    .is_some_and(|id| topic_account(topic) == Some(id))
        }))
    }
}

fn is_account_id(id: &str) -> bool {
    id.len() == 12 && id.bytes().all(|byte| byte.is_ascii_digit())
}

fn topic_account(arn: &str) -> Option<&str> {
    let mut fields = arn.splitn(6, ':');
    if fields.next()? != "arn"
        || !matches!(fields.next()?, "aws" | "aws-cn" | "aws-us-gov")
        || fields.next()? != "sns"
    {
        return None;
    }
    let region = fields.next()?;
    let account = fields.next()?;
    let topic = fields.next()?;
    (!region.is_empty() && !topic.is_empty() && is_account_id(account)).then_some(account)
}

/// Restrict remote signing certificates to Amazon SNS HTTPS endpoints.
pub fn signing_certificate_url(target: &str) -> Option<Url> {
    let url = Url::parse(target).ok()?;
    let allowed = url.scheme() == "https"
        && url
            .host_str()
            .is_some_and(|host| CERTIFICATE_HOST.is_match(host))
        && url.username().is_empty()
        && url.password().is_none()
        && url.port().is_none()
        && url.query().is_none()
        && url.fragment().is_none()
        && url.path().to_ascii_lowercase().ends_with(".pem");
    allowed.then_some(url)
}

/// The newline-delimited fields that AWS SNS signs for this notification kind.
pub fn canonical_fields(notification: &Notification) -> String {
    let mut ordered = vec![
        ("Message", Some(notification.message.as_str())),
        ("MessageId", Some(notification.message_id.as_str())),
    ];
    if notification.kind == NotificationKind::Notification {
        ordered.push(("Subject", notification.subject.as_deref()));
    } else {
        ordered.push(("SubscribeURL", notification.subscribe_url.as_deref()));
    }
    ordered.push(("Timestamp", Some(notification.timestamp.as_str())));
    if notification.kind != NotificationKind::Notification {
        ordered.push(("Token", notification.token.as_deref()));
    }
    ordered.extend([
        ("TopicArn", notification.topic_arn.as_deref()),
        ("Type", Some(notification.kind.as_str())),
    ]);
    let mut result = String::new();
    for (key, value) in ordered {
        if let Some(value) = value {
            let _ = writeln!(result, "{key}\n{value}");
        }
    }
    result
}

struct CachedCertificate {
    certificate: X509,
    loaded: Instant,
}

pub(crate) struct Verifier {
    pin: PublisherPin,
    client: Client,
    certificates: Mutex<IndexMap<Url, CachedCertificate>>,
}

impl Verifier {
    pub(crate) fn new(pin: PublisherPin) -> Result<Self> {
        let pin = pin.normalized();
        pin.validate()?;
        let client = Client::builder()
            .timeout(CERTIFICATE_TIMEOUT)
            .redirect(redirect::Policy::none())
            .build()
            .map_err(|_| InboundError::NotConfigured)?;
        Ok(Self {
            pin,
            client,
            certificates: Mutex::new(IndexMap::new()),
        })
    }

    pub(crate) fn clear_certificate_cache(&self) {
        if let Ok(mut cache) = self.certificates.lock() {
            cache.clear();
        }
    }

    pub(crate) async fn verify(&self, payload: &Notification) -> Result<bool> {
        if !self.pin.allows(payload.topic_arn.as_deref())?
            || (payload.kind != NotificationKind::Notification
                && (payload.subscribe_url.is_none() || payload.token.is_none()))
        {
            return Ok(false);
        }
        let digest = match payload.signature_version.as_str() {
            "1" => MessageDigest::sha1(),
            "2" => MessageDigest::sha256(),
            _ => return Ok(false),
        };
        let Some(signature) =
            decode_base64(&payload.signature).filter(|signature| !signature.is_empty())
        else {
            return Ok(false);
        };
        let Some(url) = signing_certificate_url(&payload.signing_cert_url) else {
            return Ok(false);
        };
        let Some(certificate) = self.certificate(url).await else {
            return Ok(false);
        };
        Ok(verify_signature(
            digest,
            &certificate,
            &signature,
            canonical_fields(payload).as_bytes(),
        ))
    }

    async fn certificate(&self, url: Url) -> Option<X509> {
        if let Some(cached) = self.certificates.lock().ok()?.get(&url) {
            if cached.loaded.elapsed() < CERTIFICATE_TTL {
                return Some(cached.certificate.clone());
            }
        }
        let certificate = self.fetch_certificate(url.clone()).await?;
        self.store_certificate(url, certificate.clone());
        Some(certificate)
    }

    fn store_certificate(&self, url: Url, certificate: X509) {
        let Ok(mut cache) = self.certificates.lock() else {
            return;
        };
        if cache.len() >= MAX_CACHED_CERTIFICATES && !cache.contains_key(&url) {
            cache.shift_remove_index(0);
        }
        cache.insert(
            url,
            CachedCertificate {
                certificate,
                loaded: Instant::now(),
            },
        );
    }

    async fn fetch_certificate(&self, url: Url) -> Option<X509> {
        let mut response = self.client.get(url).send().await.ok()?;
        if !response.status().is_success()
            || response
                .content_length()
                .is_some_and(|length| length > MAX_CERTIFICATE_BYTES as u64)
        {
            return None;
        }
        let mut pem = Vec::new();
        while let Some(chunk) = response.chunk().await.ok()? {
            if chunk.len() > MAX_CERTIFICATE_BYTES - pem.len() {
                return None;
            }
            pem.extend_from_slice(&chunk);
        }
        X509::from_pem(&pem).ok()
    }
}

fn verify_signature(
    digest: MessageDigest,
    certificate: &X509,
    signature: &[u8],
    message: &[u8],
) -> bool {
    let checked = (|| {
        let now = Asn1Time::days_from_now(0).ok()?;
        if certificate.not_before() > now.as_ref() || certificate.not_after() < now.as_ref() {
            return Some(false);
        }
        let key = certificate.public_key().ok()?;
        if key.id() != Id::RSA {
            return Some(false);
        }
        let mut verifier = sign::Verifier::new(digest, &key).ok()?;
        verifier.verify_oneshot(signature, message).ok()
    })();
    checked.unwrap_or(false)
}

#[cfg(test)]
mod tests {
    use base64::{Engine, engine::general_purpose::STANDARD};
    use molecule_api::email_inbound::Payload;
    use openssl::{
        pkey::{PKey, Private},
        rsa::Rsa,
        x509::X509NameBuilder,
    };
    use serde_json::json;

    use super::*;

    const TOPIC: &str = "arn:aws:sns:us-east-1:123456789012:rust-synthetic-inbound";
    const CERTIFICATE: &str =
        "https://sns.us-east-1.amazonaws.com/SimpleNotificationService-rust-fixture.pem";

    fn rsa_fixture() -> (PKey<Private>, X509) {
        let key = PKey::from_rsa(Rsa::generate(2048).unwrap()).unwrap();
        let mut name = X509NameBuilder::new().unwrap();
        name.append_entry_by_text("CN", "rust-synthetic-sns-signing")
            .unwrap();
        let name = name.build();
        let mut certificate = X509::builder().unwrap();
        certificate.set_subject_name(&name).unwrap();
        certificate.set_issuer_name(&name).unwrap();
        certificate.set_pubkey(&key).unwrap();
        let now = Asn1Time::days_from_now(0).unwrap();
        let tomorrow = Asn1Time::days_from_now(1).unwrap();
        certificate.set_not_before(&now).unwrap();
        certificate.set_not_after(&tomorrow).unwrap();
        certificate.sign(&key, MessageDigest::sha256()).unwrap();
        (key, certificate.build())
    }

    #[tokio::test]
    async fn sns_checks_rsa_versions_canonical_order_and_publisher_pin() {
        let (key, cert) = rsa_fixture();
        let verifier = Verifier::new(PublisherPin {
            topic_arn: Some(TOPIC.to_owned()),
            account_id: None,
        })
        .unwrap();
        verifier.store_certificate(Url::parse(CERTIFICATE).unwrap(), cert);
        let mut payload = Notification::parse(Payload::Fields(json!({
            "Type":"Notification", "Message":"rust signed notification", "MessageId":"rust-message-fixture", "Subject":"rust subject",
            "Timestamp":"2026-04-03T02:01:00Z", "Signature":"", "SignatureVersion":"2", "SigningCertURL":CERTIFICATE, "TopicArn":TOPIC,
        }).as_object().unwrap())).unwrap();
        let expected = format!(
            "Message\nrust signed notification\nMessageId\nrust-message-fixture\nSubject\nrust subject\nTimestamp\n2026-04-03T02:01:00Z\nTopicArn\n{TOPIC}\nType\nNotification\n"
        );
        assert_eq!(canonical_fields(&payload), expected);
        for (version, digest) in [("1", MessageDigest::sha1()), ("2", MessageDigest::sha256())] {
            let mut signer = sign::Signer::new(digest, &key).unwrap();
            payload.signature =
                STANDARD.encode(signer.sign_oneshot_to_vec(expected.as_bytes()).unwrap());
            payload.signature_version = version.to_owned();
            assert!(verifier.verify(&payload).await.unwrap());
        }
        payload.message.push('!');
        assert!(!verifier.verify(&payload).await.unwrap());
        payload.message.pop();
        payload.topic_arn =
            Some("arn:aws:sns:us-east-1:123456789012:rust-second-fixture".to_owned());
        assert!(!verifier.verify(&payload).await.unwrap());
        let unconfigured = Verifier::new(PublisherPin::default()).unwrap();
        assert_eq!(
            unconfigured.verify(&payload).await.unwrap_err(),
            InboundError::NotConfigured
        );
        let account_pin = PublisherPin {
            topic_arn: None,
            account_id: Some("123456789012".to_owned()),
        };
        assert!(account_pin.allows(payload.topic_arn.as_deref()).unwrap());
        assert!(
            !account_pin
                .allows(Some(
                    "arn:aws:s3:us-east-1:123456789012:rust-storage-fixture"
                ))
                .unwrap()
        );
        assert!(signing_certificate_url(CERTIFICATE).is_some());
        assert!(
            signing_certificate_url("https://sns.cn-north-1.amazonaws.com.cn/rust-fixture.pem")
                .is_some()
        );
        assert!(
            signing_certificate_url("https://s3.us-east-1.amazonaws.com/rust-fixture.pem")
                .is_none()
        );
        assert!(
            signing_certificate_url("https://sns.us-east-1.amazonaws.com:8443/rust-fixture.pem")
                .is_none()
        );
    }
}
