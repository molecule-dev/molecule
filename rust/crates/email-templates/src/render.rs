use super::{Rendered, Template, TemplateValues};
use molecule_api::{
    bond::Registry,
    i18n::{TranslateOptions, translate},
};

/// Localize the template and write the variables as text or HTML.
pub fn render(
    registry: &Registry,
    template: &Template,
    variables: &(impl TemplateValues + ?Sized),
    locale: Option<&str>,
) -> Rendered {
    let resolve = |key, fallback, html| {
        let text = translate(
            registry,
            key,
            None,
            TranslateOptions {
                default_value: Some(fallback),
                locale,
                ..TranslateOptions::default()
            },
        );
        fill(&text, variables, html)
    };
    Rendered {
        subject: resolve(&template.subject_key, &template.default_subject, false),
        text: resolve(&template.text_key, &template.default_text, false),
        html: template
            .html_key
            .as_deref()
            .filter(|key| !key.is_empty())
            .map(|key| {
                resolve(
                    key,
                    template
                        .default_html
                        .as_deref()
                        .unwrap_or(&template.default_text),
                    true,
                )
            }),
    }
}

fn fill(template: &str, variables: &(impl TemplateValues + ?Sized), html: bool) -> String {
    let mut output = String::with_capacity(template.len());
    let mut offset = 0;
    while let Some(open) = template[offset..].find("{{") {
        let open = offset + open;
        let Some(close) = template[open + 2..].find("}}") else {
            break;
        };
        let close = open + 2 + close;
        let key = template[open + 2..close].trim();
        output.push_str(&template[offset..open]);
        if key.is_empty()
            || !key
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || byte == b'_')
        {
            output.push_str("{{");
            offset = open + 2;
            continue;
        }
        let value = variables.shown(key).unwrap_or_default();
        if html {
            write_html(
                &mut output,
                &value,
                context(&template[..open]),
                &template[open..],
                variables,
            );
        } else {
            output.push_str(&value);
        }
        offset = close + 2;
    }
    output.push_str(&template[offset..]);
    output
}

enum Context<'a> {
    Text,
    Attribute {
        name: &'a str,
        prefix: &'a str,
        quote: Option<u8>,
    },
    Suppressed,
}

fn write_html(
    output: &mut String,
    value: &str,
    context: Context<'_>,
    suffix: &str,
    variables: &(impl TemplateValues + ?Sized),
) {
    match context {
        Context::Suppressed => {}
        Context::Text => escape(output, value, true),
        Context::Attribute {
            name,
            prefix,
            quote,
        } => {
            let name = name.to_ascii_lowercase();
            if name.starts_with("on") || matches!(name.as_str(), "style" | "srcdoc") {
                return;
            }
            let value = if address_attribute(&name)
                && !safe_address(&name, prefix, suffix, quote, variables)
            {
                "#"
            } else {
                value
            };
            escape(output, value, quote.is_some());
        }
    }
}

fn address_attribute(name: &str) -> bool {
    matches!(
        name,
        "href"
            | "src"
            | "action"
            | "formaction"
            | "poster"
            | "background"
            | "cite"
            | "longdesc"
            | "usemap"
            | "data"
            | "srcset"
            | "ping"
            | "xlink:href"
    )
}

fn safe_address(
    name: &str,
    prefix: &str,
    suffix: &str,
    quote: Option<u8>,
    variables: &(impl TemplateValues + ?Sized),
) -> bool {
    let end = suffix
        .bytes()
        .position(|byte| match quote {
            Some(quote) => byte == quote,
            None => byte.is_ascii_whitespace() || byte == b'>',
        })
        .unwrap_or(suffix.len());
    let address = fill(&format!("{prefix}{}", &suffix[..end]), variables, false);
    if matches!(name, "srcset" | "ping") {
        return address
            .split(|character: char| character.is_ascii_whitespace() || character == ',')
            .all(web_address);
    }
    web_address(&address)
}

fn web_address(value: &str) -> bool {
    let compact: String = value.chars().filter(|character| *character > ' ').collect();
    let Some((scheme, _)) = compact.split_once(':') else {
        return true;
    };
    let mut characters = scheme.bytes();
    let scheme_like = characters
        .next()
        .is_some_and(|byte| byte.is_ascii_alphabetic())
        && characters
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'+' | b'-' | b'.'));
    !scheme_like
        || matches!(
            scheme.to_ascii_lowercase().as_str(),
            "http" | "https" | "mailto" | "tel"
        )
}

fn escape(output: &mut String, value: &str, quoted: bool) {
    use std::fmt::Write;
    for character in value.chars() {
        match character {
            '&' => output.push_str("&amp;"),
            '<' => output.push_str("&lt;"),
            '>' => output.push_str("&gt;"),
            '"' => output.push_str("&quot;"),
            '\'' => output.push_str("&#39;"),
            character
                if !quoted && (character.is_whitespace() || matches!(character, '`' | '=')) =>
            {
                write!(output, "&#{};", u32::from(character))
                    .expect("writing to String is infallible");
            }
            _ => output.push(character),
        }
    }
}

struct Tag<'a> {
    name: &'a str,
    closing: bool,
    length: usize,
}

fn context(prefix: &str) -> Context<'_> {
    let mut remaining = prefix;
    let mut raw: Option<&str> = None;
    while let Some(start) = remaining.find('<') {
        remaining = &remaining[start..];
        if raw.is_none() {
            if let Some(comment) = remaining.strip_prefix("<!--") {
                let Some(end) = comment.find("-->") else {
                    return Context::Suppressed;
                };
                remaining = &comment[end + 3..];
                continue;
            }
        }
        if remaining.len() > 1
            && !remaining.as_bytes()[1].is_ascii_alphabetic()
            && !matches!(remaining.as_bytes()[1], b'/' | b'!')
        {
            remaining = &remaining[1..];
            continue;
        }
        if let Some(name) = raw {
            let starts_closing_raw = remaining.get(..(name.len() + 2)).is_some_and(|opening| {
                opening.starts_with("</") && opening[2..].eq_ignore_ascii_case(name)
            });
            if !starts_closing_raw {
                remaining = &remaining[1..];
                continue;
            }
        }
        match tag(remaining) {
            Err(open) => {
                return if raw.is_none() {
                    open
                } else {
                    Context::Suppressed
                };
            }
            Ok(tag) => {
                remaining = &remaining[tag.length..];
                if tag.closing {
                    if raw.is_some_and(|name| tag.name.eq_ignore_ascii_case(name)) {
                        raw = None;
                    }
                } else if raw.is_none() && raw_text(tag.name) {
                    raw = Some(tag.name);
                }
            }
        }
    }
    if raw.is_some() {
        Context::Suppressed
    } else {
        Context::Text
    }
}

fn raw_text(name: &str) -> bool {
    matches!(
        name.to_ascii_lowercase().as_str(),
        "script" | "style" | "xmp" | "iframe" | "noembed" | "noframes" | "plaintext"
    )
}

fn tag(input: &str) -> Result<Tag<'_>, Context<'_>> {
    let bytes = input.as_bytes();
    let closing = bytes.get(1) == Some(&b'/');
    let mut index = 1 + usize::from(closing);
    let name_start = index;
    while bytes
        .get(index)
        .is_some_and(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b':'))
    {
        index += 1;
    }
    let name = &input[name_start..index];
    while index < bytes.len() {
        whitespace(bytes, &mut index);
        match bytes.get(index) {
            Some(b'>') => {
                return Ok(Tag {
                    name,
                    closing,
                    length: index + 1,
                });
            }
            Some(b'/') => {
                index += 1;
                continue;
            }
            None => break,
            _ => {}
        }
        let start = index;
        while bytes
            .get(index)
            .is_some_and(|byte| !byte.is_ascii_whitespace() && !matches!(byte, b'=' | b'>' | b'/'))
        {
            index += 1;
        }
        if start == index {
            return Err(Context::Suppressed);
        }
        let attribute = &input[start..index];
        whitespace(bytes, &mut index);
        if bytes.get(index) != Some(&b'=') {
            continue;
        }
        index += 1;
        whitespace(bytes, &mut index);
        let quote = bytes
            .get(index)
            .copied()
            .filter(|byte| matches!(byte, b'\'' | b'"'));
        if quote.is_some() {
            index += 1;
        }
        let value_start = index;
        let end = match quote {
            Some(quote) => bytes[index..].iter().position(|byte| *byte == quote),
            None => bytes[index..]
                .iter()
                .position(|byte| byte.is_ascii_whitespace() || *byte == b'>'),
        };
        let Some(end) = end else {
            return Err(Context::Attribute {
                name: attribute,
                prefix: &input[value_start..],
                quote,
            });
        };
        index += end + usize::from(quote.is_some());
    }
    Err(Context::Suppressed)
}

fn whitespace(bytes: &[u8], index: &mut usize) {
    while bytes.get(*index).is_some_and(u8::is_ascii_whitespace) {
        *index += 1;
    }
}
