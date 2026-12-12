use std::collections::BTreeMap;

use base64::{Engine, engine::general_purpose::STANDARD};
use chrono::{DateTime, Utc};
use mail_parser::{Address, HeaderValue, MessageParser, MimeHeaders};
use molecule_api::email_inbound::{Attachment, InboundEmail, InboundError, Result};

use crate::notification::{append_header, unwrap_id};

const MAX_MIME_BYTES: usize = 64 * 1024 * 1024;

#[derive(Default)]
pub struct MimeOverrides {
    pub id: Option<String>,
    pub received_at: Option<DateTime<Utc>>,
}

/// Parse the RFC 5322 message bytes carried by SNS or read from an S3 receipt.
pub fn parse_raw_mime(input: &[u8], overrides: MimeOverrides) -> Result<InboundEmail> {
    if input.len() > MAX_MIME_BYTES {
        return Err(InboundError::TooLarge);
    }
    let parsed = MessageParser::default()
        .parse(input)
        .ok_or(InboundError::InvalidPayload)?;
    let mut headers = BTreeMap::new();
    for (name, value) in parsed.headers_raw() {
        let value = value.split_ascii_whitespace().collect::<Vec<_>>().join(" ");
        append_header(&mut headers, name.to_ascii_lowercase(), value);
    }
    let from = parsed
        .from()
        .into_iter()
        .flat_map(Address::iter)
        .map(|entry| match (entry.name(), entry.address()) {
            (Some(name), Some(address)) if !name.is_empty() => format!("{name} <{address}>"),
            (_, Some(address)) => address.to_owned(),
            (Some(name), None) => name.to_owned(),
            _ => String::new(),
        })
        .collect::<Vec<_>>()
        .join(", ");
    let cc = addresses(parsed.cc());
    let references = ids(parsed.references());
    let message_id = parsed.message_id().and_then(unwrap_id);
    let now = Utc::now();
    let id = overrides
        .id
        .or_else(|| message_id.clone())
        .unwrap_or_else(|| format!("ses-{}", now.timestamp_millis()));
    let received_at = overrides
        .received_at
        .or_else(|| DateTime::from_timestamp(parsed.date()?.to_timestamp(), 0))
        .unwrap_or(now);
    let attachments = parsed
        .attachments()
        .map(|part| {
            let filename = part
                .attachment_name()
                .filter(|name| !name.is_empty())
                .unwrap_or("attachment");
            let content_type = part
                .content_type()
                .and_then(|kind| Some(format!("{}/{}", kind.ctype(), kind.subtype()?)))
                .unwrap_or_else(|| "application/octet-stream".to_owned());
            let content = part.contents();
            Attachment {
                name: filename.to_owned(),
                content_type,
                content_base64: STANDARD.encode(content),
                size_bytes: u64::try_from(content.len()).ok(),
                content_id: part.content_id().and_then(unwrap_id),
            }
        })
        .collect::<Vec<_>>();
    Ok(InboundEmail {
        id,
        from,
        to: addresses(parsed.to()),
        cc: (!cc.is_empty()).then_some(cc),
        subject: parsed.subject().unwrap_or_default().to_owned(),
        text_body: content_parts(
            (0..parsed.text_body_count()).filter_map(|index| parsed.body_text(index)),
        ),
        html_body: content_parts(
            (0..parsed.html_body_count()).filter_map(|index| parsed.body_html(index)),
        ),
        attachments: (!attachments.is_empty()).then_some(attachments),
        headers,
        received_at,
        message_id,
        in_reply_to: ids(parsed.in_reply_to()).into_iter().next(),
        references: (!references.is_empty()).then_some(references),
    })
}

fn addresses(raw: Option<&Address<'_>>) -> Vec<String> {
    raw.into_iter()
        .flat_map(Address::iter)
        .filter_map(|entry| entry.address())
        .map(str::to_owned)
        .collect()
}

fn ids(field: &HeaderValue<'_>) -> Vec<String> {
    if let Some(parts) = field.as_text_list() {
        return parts.iter().filter_map(|part| unwrap_id(part)).collect();
    }
    field
        .as_text()
        .unwrap_or_default()
        .split_whitespace()
        .filter_map(unwrap_id)
        .collect()
}

fn content_parts<'a>(parts: impl Iterator<Item = std::borrow::Cow<'a, str>>) -> Option<String> {
    let result = parts.collect::<Vec<_>>();
    (!result.is_empty()).then(|| result.join("\n"))
}
