use std::collections::HashSet;

use dom_smoothie::{Config, Readability, dom_query::Document};
use htmd::HtmlToMarkdown;
use molecule_api::middleware::validation::trim_coercion_whitespace;
use molecule_api::web_content::{
    Format, Link, MAX_CONTENT_CHARS, MAX_LINK_TEXT_CHARS, MAX_LINKS, ReadableContent,
};
use url::Url;

use super::Plan;

pub(super) fn read_document(html: &str, base: Option<&Url>, plan: Plan) -> ReadableContent {
    let document = Document::from(html);
    let description = document
        .select(r#"meta[name="description"][content], meta[property="og:description"][content]"#)
        .attr("content")
        .and_then(|value| nonempty(&value));
    let title = nonempty(&document.select("title").text());
    let base = document
        .select("base[href]")
        .attr("href")
        .and_then(|value| resolve_link(&value, base))
        .or_else(|| base.cloned());
    let links = plan
        .include_links
        .then(|| collect_links(&document, base.as_ref()));

    document.select("script, style, template").remove();
    let fallback = squeeze(&document.select("body").text());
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
            Format::Markdown => HtmlToMarkdown::builder()
                .skip_tags(vec!["script", "style", "template", "iframe", "object"])
                .build()
                .convert(article.content.as_ref())
                .ok(),
        });
    let mut content = article_content.unwrap_or(fallback);
    let truncated = cap_utf16(&mut content, MAX_CONTENT_CHARS);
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
