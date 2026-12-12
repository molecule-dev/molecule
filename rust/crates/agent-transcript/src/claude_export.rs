use std::sync::LazyLock;

use molecule_api::agent_transcript::{FileWrite, Role, Session, TranscriptError, Turn, WriteKind};
use regex_lite::Regex;

use crate::{
    MAX_TRANSCRIPT, append_prose, assistant_turn, claude_code::base_session, markdown::normalize,
};

static HEADER: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?m)^\s*[▐▛█▜▝▘▀▄▌ ]*Claude Code v[0-9]").unwrap());
static VERSION: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"Claude Code v([0-9.]+)").unwrap());
static TOOL: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^([A-Z][A-Za-z]*)\((.*)\)\s*$").unwrap());
static NUMBERED: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^\s{2,}[0-9]+ ?(.*)$").unwrap());
static MORE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"…\s*\+?[0-9]+ lines?|ctrl\+o to expand").unwrap());
static LIST_ITEM: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^(?:[-*•]|[0-9]+\.) ").unwrap());

pub fn looks_like_export_text(text: &str) -> bool {
    if text.len() > MAX_TRANSCRIPT {
        return false;
    }
    let end = text
        .char_indices()
        .nth(600)
        .map_or(text.len(), |(index, _)| index);
    if HEADER.is_match(&text[..end]) {
        return true;
    }
    let text = normalize(text);
    let mut user = false;
    let mut assistant = false;
    for line in text.lines() {
        if let Some((role, _)) = marker(line, true) {
            user |= role == Role::User;
            assistant |= role == Role::Assistant;
            if user && assistant {
                return true;
            }
        }
    }
    false
}

pub fn read_export_text(text: &str) -> Result<Session, TranscriptError> {
    if text.len() > MAX_TRANSCRIPT {
        return Err(TranscriptError::TooLarge);
    }
    let text = normalize(text);
    let mut session = base_session();
    let header = text.lines().take(8).collect::<Vec<_>>().join("\n");
    session.harness_version = VERSION
        .captures(&header)
        .map(|version| version[1].to_owned());
    session.model = text
        .lines()
        .take(6)
        .map(|line| {
            line.trim_start_matches(|c: char| c.is_whitespace() || "▐▛█▜▝▘▀▄▌▗▖".contains(c))
        })
        .find(|line| line.contains(" · ") && !line.contains("Claude Code v"))
        .and_then(|line| line.split_once(" · "))
        .map(|(model, _)| model.trim())
        .filter(|model| !model.is_empty())
        .map(str::to_owned);
    let mut current = None;
    for line in text.lines() {
        if let Some((role, first)) = marker(line, false) {
            close(current.take(), &mut session);
            current = Some(Block {
                role,
                first,
                body: Vec::new(),
            });
        } else if line.starts_with("✻ ") {
            close(current.take(), &mut session);
        } else if let Some(block) = current.as_mut() {
            block.body.push(line);
        }
    }
    close(current, &mut session);
    session
        .turns
        .retain(|turn| turn.role == Role::User || !turn.text.is_empty() || !turn.files.is_empty());
    Ok(session)
}

fn marker(line: &str, require_text: bool) -> Option<(Role, &str)> {
    let mut chars = line.chars();
    let role = match chars.next()? {
        '❯' | '>' => Role::User,
        '●' | '⏺' => Role::Assistant,
        _ => return None,
    };
    let remaining = chars.as_str();
    let first = remaining.strip_prefix(' ').unwrap_or(remaining);
    if require_text
        && (!remaining.starts_with(' ') || first.chars().next().is_none_or(char::is_whitespace))
    {
        return None;
    }
    Some((role, first))
}

struct Block<'a> {
    role: Role,
    first: &'a str,
    body: Vec<&'a str>,
}

fn close(block: Option<Block<'_>>, session: &mut Session) {
    let Some(block) = block else { return };
    if block.role == Role::User {
        let mut turn = Turn::new(Role::User, None);
        let body = block
            .body
            .into_iter()
            .take_while(|line| !line.trim().is_empty())
            .map(deindent);
        turn.text = unwrap(std::iter::once(block.first).chain(body)).replace("\n\n", " ");
        session.turns.push(turn);
    } else {
        let turn = assistant_turn(&mut session.turns, None, session.model.clone());
        if let Some(call) = TOOL.captures(block.first) {
            if let Some(file) = file_diff(&call[1], &call[2], block.body) {
                turn.files.push(file);
            }
        } else {
            let text =
                unwrap(std::iter::once(block.first).chain(block.body.into_iter().map(deindent)));
            if !text.is_empty() {
                append_prose(turn, &text);
            }
        }
    }
}

fn deindent(line: &str) -> &str {
    line.strip_prefix("  ").unwrap_or(line)
}

fn unwrap<'a>(lines: impl IntoIterator<Item = &'a str>) -> String {
    let mut paragraphs = Vec::new();
    let mut current: Vec<String> = Vec::new();
    let mut in_list = false;
    for line in lines.into_iter().map(str::trim_end) {
        let item = LIST_ITEM.is_match(line);
        if in_list && !item && line.starts_with(char::is_whitespace) {
            if let Some(last) = current.last_mut() {
                last.push(' ');
                last.push_str(line.trim());
            }
            continue;
        }
        if (line.is_empty() || in_list != item) && !current.is_empty() {
            paragraphs.push(current.join(if in_list { "\n" } else { " " }));
            current.clear();
        }
        if !line.is_empty() {
            current.push(line.trim().to_owned());
        }
        in_list = item;
    }
    if !current.is_empty() {
        paragraphs.push(current.join(if in_list { "\n" } else { " " }));
    }
    paragraphs.join("\n\n")
}

fn file_diff(tool: &str, path: &str, body: Vec<&str>) -> Option<FileWrite> {
    let kind = match tool {
        "Write" => WriteKind::Create,
        "Update" | "Edit" | "MultiEdit" => WriteKind::Edit,
        _ => return None,
    };
    let mut lines: Vec<String> = Vec::new();
    let mut complete = true;
    let mut kept = false;
    for line in body {
        if MORE.is_match(line) {
            complete = false;
        } else if line.trim_start().starts_with('⎿') {
            continue;
        } else if let Some(numbered) = NUMBERED.captures(line) {
            let text = numbered[1].trim_end();
            let visible = match kind {
                WriteKind::Create => Some(text),
                WriteKind::Edit => text.strip_prefix('+'),
            }
            .filter(|text| !text.contains("No newline at end of file"));
            kept = visible.is_some();
            if let Some(text) = visible {
                lines.push(text.to_owned());
            }
        } else if let Some(last) = lines.last_mut().filter(|_| kept) {
            last.push_str(line.trim());
        }
    }
    Some(FileWrite {
        path: path.trim().to_owned(),
        kind,
        text: lines.join("\n"),
        complete: complete && !lines.is_empty(),
    })
}
