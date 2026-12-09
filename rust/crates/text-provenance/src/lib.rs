//! Word-sequence overlap attribution based on explicitly supplied transcripts.

use std::{
    collections::{HashMap, HashSet},
    num::NonZeroUsize,
    sync::LazyLock,
};

use molecule_api::{
    agent_transcript::{Role, Session},
    text_provenance::{
        Attribution, AttributionError, Input, Origin, ParagraphAttribution, Source, TextProvenance,
    },
};
use regex::Regex;
use unicode_normalization::UnicodeNormalization;

pub const SHINGLE: NonZeroUsize = NonZeroUsize::new(3).expect("nonzero default shingle size");
const MAX_TEXT_BYTES: usize = 8 * 1024 * 1024;

static LINK: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"!?\[([^\]]*)\]\([^)]*\)").expect("static Markdown link pattern"));
static URL: LazyLock<Regex> = LazyLock::new(|| {
    // JavaScript whitespace includes the byte-order mark and excludes next line.
    Regex::new(r"https?://[[^\s\u{FEFF}]\u{0085}]+").expect("static HTTP URL pattern")
});
static WORD: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"[\p{L}\p{N}]+").expect("static Unicode word pattern"));

pub fn words(text: &str) -> Vec<String> {
    let normalized = text.nfkc().collect::<String>();
    let without_links = LINK.replace_all(&normalized, "$1");
    let without_urls = URL.replace_all(&without_links, " ");
    let lowercase = without_urls.to_lowercase();
    WORD.find_iter(&lowercase)
        .map(|word| word.as_str().to_owned())
        .collect()
}

pub fn shingles(words: &[String], size: NonZeroUsize) -> impl Iterator<Item = String> + '_ {
    words.windows(size.get()).map(|window| window.join(" "))
}

#[derive(Default)]
struct Index {
    human: HashSet<String>,
    human_short: HashSet<String>,
    ai: HashMap<String, Vec<Source>>,
    ai_short: HashMap<String, Vec<Source>>,
}

impl Index {
    fn new(sessions: &[Session]) -> Self {
        let mut index = Self::default();
        for (session, transcript) in sessions.iter().enumerate() {
            for (turn, message) in transcript.turns.iter().enumerate() {
                if message.role == Role::User {
                    let text = words(&message.text);
                    index.human.extend(shingles(&text, SHINGLE));
                    index.human_short.extend(short_phrases(&text));
                    continue;
                }
                let source = Source { session, turn };
                let mut sequences = HashSet::new();
                let texts = std::iter::once(message.text.as_str())
                    .chain(message.files.iter().map(|file| file.text.as_str()));
                for text in texts {
                    let text = words(text);
                    sequences.extend(shingles(&text, SHINGLE));
                    for phrase in short_phrases(&text).collect::<HashSet<_>>() {
                        index.ai_short.entry(phrase).or_default().push(source);
                    }
                }
                for sequence in sequences {
                    index.ai.entry(sequence).or_default().push(source);
                }
            }
        }
        index
    }
}

fn short_phrases(words: &[String]) -> impl Iterator<Item = String> + '_ {
    words.iter().cloned().chain(shingles(
        words,
        NonZeroUsize::new(2).expect("nonzero phrase length"),
    ))
}

pub struct Overlap;

impl TextProvenance for Overlap {
    fn attribute(&self, input: Input<'_>) -> Result<Attribution, AttributionError> {
        let minimum = input.options.min_ai_share.unwrap_or(0.5);
        if !(0.0..=1.0).contains(&minimum) {
            return Err(AttributionError::InvalidMinimumShare);
        }
        validate_size(&input)?;
        let index = Index::new(input.sessions);
        let paragraphs = input
            .paragraphs
            .iter()
            .enumerate()
            .map(|(i, text)| paragraph(i, text, &index, input.sessions, minimum))
            .collect::<Vec<_>>();
        let words = paragraphs.iter().map(|entry| entry.words).sum();
        let ai_words = paragraphs
            .iter()
            .filter(|entry| entry.origin == Origin::Ai)
            .map(|entry| entry.words)
            .sum();
        let mut seen = HashSet::new();
        let prompts = paragraphs
            .iter()
            .filter_map(|entry| entry.prompt.as_deref())
            .filter(|prompt| !prompt.is_empty() && seen.insert(*prompt))
            .map(str::to_owned)
            .collect();
        let ai_share = if words == 0 {
            0.0
        } else {
            ai_words as f64 / words as f64
        };
        Ok(Attribution {
            paragraphs,
            words,
            ai_words,
            ai_share,
            prompts,
        })
    }
}

fn validate_size(input: &Input<'_>) -> Result<(), AttributionError> {
    let mut texts = input
        .sessions
        .iter()
        .flat_map(|session| &session.turns)
        .flat_map(|turn| {
            std::iter::once(turn.text.len()).chain(turn.files.iter().map(|file| file.text.len()))
        })
        .chain(input.paragraphs.iter().map(String::len));
    texts.try_fold(0_usize, |length, next| {
        length
            .checked_add(next)
            .filter(|sum| *sum <= MAX_TEXT_BYTES)
            .ok_or(AttributionError::TooLarge)
    })?;
    Ok(())
}

fn paragraph(
    index: usize,
    text: &str,
    sources: &Index,
    sessions: &[Session],
    minimum: f64,
) -> ParagraphAttribution {
    let tokens = words(text);
    let mut entry = ParagraphAttribution {
        index,
        origin: Origin::Human,
        words: tokens.len(),
        ai_words: 0,
        prompt: None,
        model: None,
        source: None,
    };
    if tokens.is_empty() {
        return entry;
    }

    let mut votes = HashMap::<Source, usize>::new();
    let mut vote = |contributors: &[Source]| {
        for contributor in contributors {
            *votes.entry(*contributor).or_default() += 1;
        }
    };
    if tokens.len() < SHINGLE.get() {
        let phrase = tokens.join(" ");
        if !sources.human_short.contains(&phrase) {
            if let Some(contributors) = sources.ai_short.get(&phrase) {
                entry.ai_words = tokens.len();
                vote(contributors);
            }
        }
    } else {
        let mut ai = vec![false; tokens.len()];
        let mut human = vec![false; tokens.len()];
        for (index, sequence) in shingles(&tokens, SHINGLE).enumerate() {
            let window = index..index + SHINGLE.get();
            if let Some(contributors) = sources.ai.get(&sequence) {
                ai[window.clone()].fill(true);
                vote(contributors);
            }
            if sources.human.contains(&sequence) {
                human[window].fill(true);
            }
        }
        entry.ai_words = ai
            .into_iter()
            .zip(human)
            .filter(|&(ai, human)| ai && !human)
            .count();
    }

    if entry.ai_words as f64 / (tokens.len() as f64) < minimum {
        return entry;
    }
    if let Some((source, _)) = votes
        .into_iter()
        .max_by_key(|&(source, count)| (count, source))
    {
        let session = &sessions[source.session];
        let turn = &session.turns[source.turn];
        entry.origin = Origin::Ai;
        entry.source = Some(source);
        entry.model = turn.model.clone().or_else(|| session.model.clone());
        entry.prompt = session.turns[..source.turn]
            .iter()
            .rev()
            .find(|turn| turn.role == Role::User)
            .map(|turn| turn.text.clone());
    }
    entry
}
