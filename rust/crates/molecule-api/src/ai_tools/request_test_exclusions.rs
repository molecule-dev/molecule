//! Request-scoped test-title exclusions for Playwright runs (`--grep-invert`).

use fancy_regex::Regex as FancyRegex;
use serde::{Deserialize, Serialize};

use super::command_position::{located_command_segments, statement_argument_end};
use super::no_test_run::command_runs_no_tests;

/// Result of applying request-scoped exclusions to a command.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RequestScopedCommand {
    pub command: String,
    pub note: Option<String>,
}

/// Decode a static POSIX shell word without evaluating expansions or substitutions.
fn literal_word(word: &str) -> Option<String> {
    let mut quote: Option<char> = None;
    let mut value = String::new();
    let mut chars = word.chars();
    while let Some(ch) = chars.next() {
        if quote == Some('\'') {
            if ch == '\'' {
                quote = None;
            } else {
                value.push(ch);
            }
        } else if ch == '\\' {
            let next = chars.next()?;
            if quote == Some('"') && !matches!(next, '$' | '`' | '"' | '\\' | '\n') {
                value.push('\\');
            }
            if next != '\n' {
                value.push(next);
            }
        } else if Some(ch) == quote {
            quote = None;
        } else if quote.is_none() && (ch == '\'' || ch == '"') {
            quote = Some(ch);
        } else if ch == '$'
            || ch == '`'
            || (quote.is_none()
                && (ch.is_whitespace() || matches!(ch, ';' | '&' | '|' | '<' | '>' | '(' | ')')))
        {
            return None;
        } else {
            value.push(ch);
        }
    }
    if quote.is_some() { None } else { Some(value) }
}

pub(crate) fn escape_regex_literal(input: &str) -> String {
    let mut out = String::with_capacity(input.len() + 8);
    for ch in input.chars() {
        if matches!(
            ch,
            '.' | '*' | '+' | '?' | '^' | '$' | '{' | '}' | '(' | ')' | '|' | '[' | ']' | '\\'
        ) {
            out.push('\\');
        }
        out.push(ch);
    }
    out
}

/// Combines request-excluded literal test titles with any existing `--grep-invert` / `-G` pattern.
/// Returns `None` if no change is needed or if an existing exclusion is dynamic/invalid.
pub fn request_exclusion_pattern(args: &[String], titles: &[String]) -> Option<String> {
    let mut excluded: Vec<String> = Vec::new();
    for title in titles {
        if !title.trim().is_empty() && !excluded.contains(title) {
            excluded.push(title.clone());
        }
    }
    if excluded.is_empty() || args.iter().any(|a| a == "--") {
        return None;
    }
    let mut pattern: Option<String> = Some(String::new());
    let mut i = 0usize;
    while i < args.len() {
        let arg = args[i].as_str();
        if arg == "--grep-invert" || arg == "-G" {
            i += 1;
            let next = args.get(i).map(|s| s.as_str()).unwrap_or("");
            pattern = literal_word(next);
        } else if let Some(rest) = arg.strip_prefix("--grep-invert=") {
            pattern = literal_word(rest);
        } else if let Some(rest) = arg.strip_prefix("-G") {
            if !rest.is_empty() {
                pattern = literal_word(rest);
            }
        }
        i += 1;
    }
    let pattern = pattern?;
    if !pattern.is_empty() {
        let regex = FancyRegex::new(&pattern).ok()?;
        let all_matched = excluded
            .iter()
            .all(|title| regex.is_match(title).unwrap_or(false));
        if all_matched {
            return None;
        }
    }
    let literal = excluded
        .iter()
        .map(|title| format!("(?:{})$", escape_regex_literal(title)))
        .collect::<Vec<_>>()
        .join("|");
    if pattern.is_empty() {
        Some(literal)
    } else {
        Some(format!("(?:{pattern})|(?:{literal})"))
    }
}

/// Applies request-excluded test titles to every `playwright test` statement in `command`.
pub fn request_scoped_command<F>(command: &str, titles: &[String], quote: F) -> RequestScopedCommand
where
    F: Fn(&str) -> String,
{
    if titles.is_empty() || command_runs_no_tests(command) {
        return RequestScopedCommand {
            command: command.to_string(),
            note: None,
        };
    }
    let mut placements: Vec<(usize, String)> = Vec::new();
    for located in located_command_segments(command) {
        let Some(seg) = located.segment else {
            continue;
        };
        if seg.program != "playwright" || seg.args.first().map(|s| s.as_str()) != Some("test") {
            continue;
        }
        let (Some(start), Some(end)) = (located.start, located.end) else {
            continue;
        };
        if let (Some(pattern), Some(at)) = (
            request_exclusion_pattern(&seg.args, titles),
            statement_argument_end(command, start, end),
        ) {
            placements.push((at, pattern));
        }
    }
    if placements.is_empty() {
        return RequestScopedCommand {
            command: command.to_string(),
            note: None,
        };
    }
    placements.sort_by_key(|a| std::cmp::Reverse(a.0));
    let mut out = command.to_string();
    for (at, pattern) in placements {
        let insertion = format!(" --grep-invert {}", quote(&pattern));
        out.insert_str(at, &insertion);
    }
    RequestScopedCommand {
        command: out,
        note: Some(
            "Applied the test titles the request excludes before this walk starts; existing exclusions remain in effect."
                .to_string(),
        ),
    }
}
