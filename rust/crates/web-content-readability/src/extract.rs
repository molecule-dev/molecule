use std::{collections::HashSet, sync::LazyLock};

use dom_smoothie::{Config, Readability, dom_query::Document};
use htmd::{
    HtmlToMarkdown,
    element_handler::{Context, ContextKind, Element, HandlerResult, Handlers},
};
use molecule_api::middleware::validation::trim_coercion_whitespace;
use molecule_api::web_content::{
    Format, Link, MAX_CONTENT_CHARS, MAX_LINK_TEXT_CHARS, MAX_LINKS, ReadableContent,
};
use url::Url;

use super::Plan;

static MARKDOWN: LazyLock<HtmlToMarkdown> = LazyLock::new(|| {
    HtmlToMarkdown::builder()
        .skip_tags(vec!["script", "style", "template", "iframe", "object"])
        .add_handler(vec!["del", "s", "strike"], strikethrough_handler)
        .add_handler(vec!["input"], checkbox_handler)
        .build()
});

fn strikethrough_handler(handlers: &dyn Handlers, element: &Element) -> Option<HandlerResult> {
    let raw = handlers.walk_children_content(
        element.node,
        Context {
            kind: ContextKind::Inline,
            ..element.context
        },
    );
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Some(raw.into());
    }
    let lead = raw.len() - raw.trim_start().len();
    let trail = raw.len() - raw.trim_end().len();
    let prefix = &raw[..lead];
    let suffix = &raw[raw.len() - trail..];
    Some(format!("{prefix}~~{trimmed}~~{suffix}").into())
}

fn checkbox_handler(_handlers: &dyn Handlers, element: &Element) -> Option<HandlerResult> {
    let is_checkbox = element
        .node
        .attr("type")
        .is_some_and(|value| value.eq_ignore_ascii_case("checkbox"));
    if !is_checkbox {
        return None;
    }
    let in_list_item = element.node.parent().is_some_and(|parent| {
        parent
            .tag_name()
            .is_some_and(|tag| tag.eq_ignore_ascii_case("li"))
            || (parent
                .tag_name()
                .is_some_and(|tag| tag.eq_ignore_ascii_case("p"))
                && parent.parent().is_some_and(|grand| {
                    grand
                        .tag_name()
                        .is_some_and(|tag| tag.eq_ignore_ascii_case("li"))
                }))
    });
    if !in_list_item {
        return None;
    }
    let checked = element.node.attr("checked").is_some();
    Some(if checked { "[x] " } else { "[ ] " }.into())
}

/// Options for standalone HTML extraction via [`extract_readable`].
#[derive(Clone, Debug, Default)]
pub struct ExtractOptions {
    pub base_url: Option<String>,
    pub format: Format,
    pub include_links: bool,
    pub max_content_chars: Option<usize>,
}

/// Extract readable content from an HTML string without performing any network I/O.
pub fn extract_readable(html: &str, options: &ExtractOptions) -> ReadableContent {
    let base = options
        .base_url
        .as_deref()
        .filter(|value| !value.is_empty())
        .and_then(|raw| Url::parse(raw).ok())
        .filter(|url| {
            matches!(url.scheme(), "http" | "https")
                && url.username().is_empty()
                && url.password().is_none()
        });
    let plan = Plan {
        format: options.format,
        include_links: options.include_links,
    };
    read_document_with_cap(
        html,
        base.as_ref(),
        plan,
        options.max_content_chars.unwrap_or(MAX_CONTENT_CHARS),
    )
}

pub(super) fn read_document(html: &str, base: Option<&Url>, plan: Plan) -> ReadableContent {
    read_document_with_cap(html, base, plan, MAX_CONTENT_CHARS)
}

fn read_document_with_cap(
    html: &str,
    base: Option<&Url>,
    plan: Plan,
    max_content_chars: usize,
) -> ReadableContent {
    let document = Document::from(html);
    let description = document
        .select(r#"meta[name="description"][content], meta[property="og:description"][content]"#)
        .attr("content")
        .and_then(|value| nonempty(&value));
    let title = document
        .select("title")
        .nodes()
        .first()
        .and_then(|node| nonempty(&node.text()));
    let base = document
        .select("base[href]")
        .attr("href")
        .and_then(|value| resolve_link(&value, base))
        .or_else(|| base.cloned());
    let links = plan
        .include_links
        .then(|| collect_links(&document, base.as_ref()));

    // Remove `<template>` before scoring while keeping `<script type="application/ld+json">`
    // intact for Readability metadata extraction (`dom_smoothie` strips scripts after JSON-LD).
    document.select("template").remove();
    let config = Config {
        max_elements_to_parse: 50_000,
        ..Config::default()
    };
    let article =
        Readability::with_document(document, base.as_ref().map(Url::as_str), Some(config))
            .and_then(|mut reader| reader.parse())
            .ok();
    let article_title = article.as_ref().and_then(|value| nonempty(&value.title));
    let article_content = article
        .filter(|article| !article.content.trim().is_empty())
        .and_then(|article| match plan.format {
            Format::Text => Some(squeeze(&article.text_content)),
            Format::Markdown => MARKDOWN.convert(article.content.as_ref()).ok(),
        });
    let mut content = article_content.unwrap_or_else(|| {
        let fallback_doc = Document::from(html);
        fallback_doc.select("script, style, template").remove();
        squeeze(&fallback_doc.select("body").text())
    });
    let truncated = cap_utf16(&mut content, max_content_chars);
    ReadableContent {
        url: None,
        final_url: None,
        status_code: None,
        content_type: None,
        title: article_title.or(title),
        description,
        content,
        format: plan.format,
        links,
        truncated,
        bytes: html.len() as u64,
    }
}

fn collect_links(document: &Document, base: Option<&Url>) -> Vec<Link> {
    let mut seen = HashSet::new();
    document
        .select("a[href]")
        .nodes()
        .iter()
        .filter_map(|anchor| {
            let href = anchor.attr("href")?;
            let parsed = resolve_link(&href, base)?;
            let url = parsed.to_string();
            if !seen.insert(url.clone()) {
                return None;
            }
            let mut text = squeeze(&anchor.text());
            cap_utf16(&mut text, MAX_LINK_TEXT_CHARS);
            Some(Link { url, text })
        })
        .take(MAX_LINKS)
        .collect()
}

fn resolve_link(href: &str, base: Option<&Url>) -> Option<Url> {
    if href.is_empty() {
        return None;
    }
    let url = match base {
        Some(base) => base.join(href),
        None => Url::parse(href),
    }
    .ok()?;
    (matches!(url.scheme(), "http" | "https")
        && url.username().is_empty()
        && url.password().is_none())
    .then_some(url)
}

fn nonempty(value: &str) -> Option<String> {
    let value = trim_coercion_whitespace(value);
    (!value.is_empty()).then(|| value.to_owned())
}

fn squeeze(text: &str) -> String {
    let normalized = text.split_ascii_whitespace().collect::<Vec<_>>().join(" ");
    trim_coercion_whitespace(&normalized).to_owned()
}

fn cap_utf16(text: &mut String, limit: usize) -> bool {
    let mut units = 0;
    for (index, character) in text.char_indices() {
        units += character.len_utf16();
        if units > limit {
            text.truncate(index);
            return true;
        }
    }
    false
}
