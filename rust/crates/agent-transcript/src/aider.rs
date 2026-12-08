use std::{collections::BTreeSet, sync::LazyLock};

use molecule_api::agent_transcript::{
    FileWrite, Input, Role, Session, TranscriptError, TranscriptReader, Turn, WriteKind,
};
use regex_lite::Regex;

use crate::{MAX_TRANSCRIPT, append_prose, markdown::normalize};

static START: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^# aider chat started at (\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2})$")
        .expect("static Aider start marker")
});
static USER: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^#### (.*?) {2}$").expect("static Aider user marker"));
static TOOL: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^>(?: (.*?))? {2}$").expect("static Aider tool marker"));
static MODEL: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^(?:Main model|Model): (\S+) with ").expect("static Aider model marker")
});

pub struct AiderReader;

impl TranscriptReader for AiderReader {
    fn format(&self) -> &'static str {
        "aider"
    }

    fn label(&self) -> &str {
        "Aider"
    }

    fn detect(&self, input: Input<'_>) -> bool {
        input.text.len() <= MAX_TRANSCRIPT
            && normalize(input.text)
                .lines()
                .any(|line| START.is_match(line.trim_end()))
    }

    fn read(&self, input: Input<'_>) -> Result<Session, TranscriptError> {
        if input.text.len() > MAX_TRANSCRIPT {
            return Err(TranscriptError::TooLarge);
        }
        let text = normalize(input.text);
        let mut history = History::default();
        let mut started_at = None;
        let mut block = None;
        for line in text.lines() {
            if let Some(start) = START.captures(line.trim_end()) {
                if let Some(block) = block.take() {
                    history.process(block);
                }
                history.finish_assistant();
                started_at.get_or_insert_with(|| format!("{}T{}", &start[1], &start[2]));
                continue;
            }
            if started_at.is_none() {
                continue;
            }
            let (kind, body) = line_kind(line);
            if block
                .as_ref()
                .is_some_and(|block: &Block<'_>| block.kind != kind)
            {
                history.process(block.take().expect("current block is present"));
            }
            block
                .get_or_insert_with(|| Block {
                    kind,
                    lines: Vec::new(),
                })
                .lines
                .push(body);
        }
        let started_at = started_at.ok_or(TranscriptError::UnsupportedFormat)?;
        if let Some(block) = block {
            history.process(block);
        }
        history.finish_assistant();
        let model = (history.models.len() == 1)
            .then(|| history.models.pop_first())
            .flatten()
            .map(str::to_owned);
        Ok(Session {
            format: self.format().into(),
            harness: self.label().into(),
            harness_version: None,
            model,
            started_at: Some(started_at),
            turns: history.turns,
        })
    }
}

#[derive(Clone, Copy, Eq, PartialEq)]
enum Kind {
    User,
    Assistant,
    Tool,
}

struct Block<'a> {
    kind: Kind,
    lines: Vec<&'a str>,
}

fn line_kind(line: &str) -> (Kind, &str) {
    if let Some(user) = USER.captures(line) {
        return (
            Kind::User,
            user.get(1).map_or("", |message| message.as_str()),
        );
    }
    if let Some(tool) = TOOL.captures(line) {
        return (
            Kind::Tool,
            tool.get(1).map_or("", |message| message.as_str()),
        );
    }
    (Kind::Assistant, line)
}

#[derive(Default)]
struct History<'a> {
    turns: Vec<Turn>,
    assistant: Option<Turn>,
    applied: Vec<&'a str>,
    model: Option<&'a str>,
    models: BTreeSet<&'a str>,
}

impl<'a> History<'a> {
    fn process(&mut self, block: Block<'a>) {
        if block.kind == Kind::Tool {
            for line in block.lines {
                if let Some(model) = MODEL.captures(line).and_then(|model| model.get(1)) {
                    self.model = Some(model.as_str());
                    self.models.insert(model.as_str());
                }
                if let Some(path) = line
                    .strip_prefix("Applied edit to ")
                    .filter(|path| !path.is_empty())
                {
                    if self.assistant.is_some() {
                        self.applied.push(path.trim());
                    }
                }
            }
            return;
        }
        let body = block.lines.join("\n");
        let body = body.trim();
        if body.is_empty() {
            return;
        }
        if block.kind == Kind::User {
            if body == "<blank>" || body.starts_with('/') {
                return;
            }
            self.finish_assistant();
            let mut turn = Turn::new(Role::User, None);
            turn.text = body.into();
            self.turns.push(turn);
        } else {
            let assistant = self.assistant.get_or_insert_with(|| {
                let mut turn = Turn::new(Role::Assistant, None);
                turn.model = self.model.map(str::to_owned);
                turn
            });
            append_prose(assistant, body);
        }
    }

    fn finish_assistant(&mut self) {
        if let Some(mut turn) = self.assistant.take() {
            turn.files = applied_writes(&turn.text, &self.applied);
            self.turns.push(turn);
        }
        self.applied.clear();
    }
}

pub struct EditBlock {
    pub path: String,
    pub search: String,
    pub replace: String,
}

pub fn edit_blocks(text: &str) -> Vec<EditBlock> {
    let lines: Vec<_> = text.lines().collect();
    let mut blocks = Vec::new();
    let mut index = 0;
    while index < lines.len() {
        let origin = index;
        index += 1;
        if lines[origin].trim() != "<<<<<<< SEARCH" {
            continue;
        }
        let Some(path) = lines[origin.saturating_sub(3)..origin]
            .iter()
            .rev()
            .map(|line| line.trim())
            .find(|line| !line.is_empty() && !line.starts_with("\x60\x60\x60"))
        else {
            continue;
        };
        let path = path
            .trim_start_matches(|c: char| c.is_whitespace() || matches!(c, '*' | '\x60' | '#'))
            .trim_end_matches(|c: char| c.is_whitespace() || matches!(c, '*' | '\x60' | ':'));
        let Some(separator) = lines[index..]
            .iter()
            .position(|line| line.trim() == "=======")
            .map(|found| index + found)
        else {
            break;
        };
        let Some(end) = lines[separator + 1..]
            .iter()
            .position(|line| line.trim() == ">>>>>>> REPLACE")
            .map(|found| separator + 1 + found)
        else {
            break;
        };
        if !path.is_empty() {
            blocks.push(EditBlock {
                path: path.into(),
                search: lines[index..separator].join("\n"),
                replace: lines[separator + 1..end].join("\n"),
            });
        }
        index = end + 1;
    }
    blocks
}

fn whole_file(text: &str, path: &str) -> Option<String> {
    let mut lines = text.lines().peekable();
    while let Some(line) = lines.next() {
        if line.trim() != path {
            continue;
        }
        let count = lines.peek().map_or(0, |line| {
            line.trim().bytes().take_while(|&c| c == b'\x60').count()
        });
        if count < 3 {
            continue;
        }
        let fence = "\x60".repeat(count);
        lines.next();
        return Some(
            lines
                .take_while(|line| line.trim() != fence)
                .collect::<Vec<_>>()
                .join("\n"),
        );
    }
    None
}

fn applied_writes(prose: &str, applied: &[&str]) -> Vec<FileWrite> {
    let blocks = edit_blocks(prose);
    let mut writes = Vec::new();
    for path in applied {
        let previous = writes.len();
        writes.extend(
            blocks
                .iter()
                .filter(|block| paths_match(&block.path, path))
                .map(|block| FileWrite {
                    path: (*path).into(),
                    kind: if block.search.trim().is_empty() {
                        WriteKind::Create
                    } else {
                        WriteKind::Edit
                    },
                    text: block.replace.clone(),
                    complete: true,
                }),
        );
        if previous == writes.len() {
            let file = whole_file(prose, path);
            writes.push(FileWrite {
                path: (*path).into(),
                kind: if file.is_some() {
                    WriteKind::Create
                } else {
                    WriteKind::Edit
                },
                complete: file.is_some(),
                text: file.unwrap_or_default(),
            });
        }
    }
    writes
}

fn paths_match(left: &str, right: &str) -> bool {
    left == right
        || left
            .strip_suffix(right)
            .is_some_and(|prefix| prefix.ends_with('/'))
        || right
            .strip_suffix(left)
            .is_some_and(|prefix| prefix.ends_with('/'))
}
