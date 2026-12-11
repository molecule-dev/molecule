use std::collections::{BTreeMap, btree_map::Entry};

use chrono::{DateTime, SecondsFormat, Utc};
use imap_proto::{AttributeValue, BodyStructure, MessageSection, SectionPath};
use mail_parser::{Address, Message, MessageParser, MimeHeaders, PartType};

use crate::{
    Attachment, FullMessage, HeaderValue, ImapAddress, ImapError, MessageSummary, Result,
    transport::MAX_MESSAGE,
};

pub fn parse_headers(raw: &[u8]) -> BTreeMap<String, HeaderValue> {
    let raw = String::from_utf8_lossy(raw);
    let mut headers = BTreeMap::new();
    let mut current: Option<(String, String)> = None;
    for line in raw.lines() {
        if let Some(continuation) = line.strip_prefix([' ', '\t']) {
            if let Some((_, value)) = current.as_mut() {
                value.push(' ');
                value.push_str(continuation.trim_start_matches([' ', '\t']));
            }
            continue;
        }
        if let Some((key, value)) = current.take() {
            append_header(&mut headers, key, value);
        }
        if let Some((name, value)) = line.split_once(':') {
            if !name.is_empty()
                && name
                    .bytes()
                    .all(|byte| matches!(byte, b'!'..=b'9' | b';'..=b'~'))
            {
                current = Some((
                    name.to_ascii_lowercase(),
                    value.strip_prefix([' ', '\t']).unwrap_or(value).to_owned(),
                ));
            }
        }
    }
    if let Some((key, value)) = current {
        append_header(&mut headers, key, value);
    }
    headers
}

fn append_header(headers: &mut BTreeMap<String, HeaderValue>, key: String, value: String) {
    match headers.entry(key) {
        Entry::Vacant(entry) => {
            entry.insert(HeaderValue::Single(value));
        }
        Entry::Occupied(mut entry) => match entry.get_mut() {
            HeaderValue::Single(first) => {
                let first = std::mem::take(first);
                entry.insert(HeaderValue::Multiple(vec![first, value]));
            }
            HeaderValue::Multiple(values) => values.push(value),
        },
    }
}

pub(crate) fn summary(attrs: &[AttributeValue<'_>]) -> Option<MessageSummary> {
    let uid = attrs.iter().find_map(|attr| match attr {
        AttributeValue::Uid(uid) => Some(*uid),
        _ => None,
    })?;
    let bytes = attrs.iter().find_map(|attr| match attr {
        AttributeValue::BodySection {
            section: Some(SectionPath::Full(MessageSection::Header)),
            data,
            ..
        }
        | AttributeValue::Rfc822Header(data) => data.as_deref(),
        _ => None,
    });
    let message = bytes.and_then(|bytes| MessageParser::default().parse_headers(bytes));
    let date = date_wire(message.as_ref(), internal_date(attrs));
    let mut flags = Vec::new();
    let mut has_attachments = false;
    for attr in attrs {
        match attr {
            AttributeValue::Flags(values) => flags.extend(values.iter().map(ToString::to_string)),
            AttributeValue::BodyStructure(body) => has_attachments |= has_attachment(body),
            _ => {}
        }
    }
    Some(MessageSummary {
        uid,
        from: addresses(message.as_ref().and_then(Message::from)),
        to: addresses(message.as_ref().and_then(Message::to)),
        subject: message
            .as_ref()
            .and_then(Message::subject)
            .map(str::trim)
            .unwrap_or_default()
            .into(),
        date,
        has_attachments,
        flags,
    })
}

pub(crate) fn full_message(uid: u32, attrs: &[AttributeValue<'_>]) -> Result<FullMessage> {
    let body = attrs
        .iter()
        .find_map(|attr| match attr {
            AttributeValue::BodySection {
                section: None,
                data,
                ..
            }
            | AttributeValue::Rfc822(data) => data.as_deref(),
            _ => None,
        })
        .ok_or(ImapError::ProtocolError)?;
    if body.len() > MAX_MESSAGE || attrs.iter().any(|attr| matches!(
        attr, AttributeValue::Rfc822Size(size) if *size as usize > MAX_MESSAGE || *size as usize > body.len()
    )) {
        return Err(ImapError::ProtocolError);
    }
    let message = MessageParser::default()
        .parse(body)
        .ok_or(ImapError::ProtocolError)?;
    let mut text = None;
    let mut html = None;
    for part in message.text_bodies().chain(message.html_bodies()) {
        match &part.body {
            PartType::Text(content) if text.is_none() => text = Some(content.to_string()),
            PartType::Html(content) if html.is_none() => html = Some(content.to_string()),
            _ => {}
        }
    }
    let attachments = message
        .attachments()
        .map(|part| {
            let content = part.contents().to_vec();
            let content_id = part
                .content_id()
                .map(|id| {
                    id.strip_prefix('<')
                        .and_then(|inner| inner.strip_suffix('>'))
                        .unwrap_or(id)
                })
                .filter(|id| !id.is_empty())
                .map(str::to_owned);
            let disposition = part.content_disposition();
            let inline = disposition.is_some_and(mail_parser::ContentType::is_inline)
                || (disposition.is_none() && content_id.is_some());
            Attachment {
                content_id,
                filename: part.attachment_name().map(str::to_owned),
                content_type: part.content_type().map_or_else(
                    || "application/octet-stream".into(),
                    |kind| {
                        format!(
                            "{}/{}",
                            kind.ctype().to_ascii_lowercase(),
                            kind.subtype()
                                .unwrap_or("octet-stream")
                                .to_ascii_lowercase()
                        )
                    },
                ),
                size: content.len(),
                content,
                inline,
            }
        })
        .collect();
    let header_end = body
        .windows(4)
        .position(|part| part == b"\r\n\r\n")
        .or_else(|| body.windows(2).position(|part| part == b"\n\n"))
        .unwrap_or(body.len());
    Ok(FullMessage {
        uid,
        from: addresses(message.from()),
        to: addresses(message.to()),
        cc: addresses(message.cc()),
        subject: message.subject().map(str::trim).unwrap_or_default().into(),
        date: date_wire(Some(&message), internal_date(attrs)),
        text,
        html,
        attachments,
        headers: parse_headers(&body[..header_end]),
    })
}

fn internal_date(attrs: &[AttributeValue<'_>]) -> Option<DateTime<Utc>> {
    attrs.iter().find_map(|attr| match attr {
        AttributeValue::InternalDate(date) => {
            DateTime::parse_from_str(date, "%d-%b-%Y %H:%M:%S %z")
                .ok()
                .map(|date| date.with_timezone(&Utc))
        }
        _ => None,
    })
}

fn date_wire(message: Option<&Message<'_>>, internal_date: Option<DateTime<Utc>>) -> String {
    message
        .and_then(Message::date)
        .and_then(|date| DateTime::from_timestamp(date.to_timestamp(), 0))
        .or(internal_date)
        .unwrap_or(DateTime::UNIX_EPOCH)
        .to_rfc3339_opts(SecondsFormat::Millis, true)
}

fn addresses(address: Option<&Address<'_>>) -> Vec<ImapAddress> {
    address
        .into_iter()
        .flat_map(Address::iter)
        .filter_map(|address| {
            Some(ImapAddress {
                name: address
                    .name()
                    .filter(|name| !name.is_empty())
                    .map(str::to_owned),
                address: address.address()?.to_owned(),
            })
        })
        .collect()
}

fn has_attachment(body: &BodyStructure<'_>) -> bool {
    let common = match body {
        BodyStructure::Basic { common, .. }
        | BodyStructure::Text { common, .. }
        | BodyStructure::Message { common, .. }
        | BodyStructure::Multipart { common, .. } => common,
    };
    let disposition = common.disposition.as_ref();
    if disposition.is_some_and(|kind| kind.ty.eq_ignore_ascii_case("attachment")) {
        return true;
    }
    let file = disposition
        .and_then(|kind| kind.params.as_ref())
        .into_iter()
        .flatten()
        .any(|(key, value)| key.eq_ignore_ascii_case("filename") && !value.is_empty())
        || common
            .ty
            .params
            .as_ref()
            .into_iter()
            .flatten()
            .any(|(key, value)| key.eq_ignore_ascii_case("name") && !value.is_empty());
    if file && !disposition.is_some_and(|kind| kind.ty.eq_ignore_ascii_case("inline")) {
        return true;
    }
    match body {
        BodyStructure::Multipart { bodies, .. } => bodies.iter().any(has_attachment),
        _ => false,
    }
}
