//! Document chunking and question answering with an explicitly managed collection.

use std::num::NonZeroUsize;

use molecule_api::{
    ai::Chat,
    bond::Registry,
    embeddings::EMBEDDINGS,
    rag::Error,
    vector::{Filter, Query, Record, VECTOR_STORE},
};
use serde::Serialize;
use serde_json::{Map, Value};

use crate::{TOP_K, generation};

const MAX_DOCUMENT_BYTES: usize = 4 * 1024 * 1024;
const MAX_CHUNK_BYTES: usize = 8 * 1024 * 1024;
const MAX_CHUNKS: usize = 10_000;
const MAX_PROMPT_BYTES: usize = 1024 * 1024;
const DEFAULT_PROMPT: &str = "You are a helpful assistant answering questions using ONLY the provided context.\n\nIf the answer is not in the context, say \"I don't know based on the provided sources.\"\n\nCite source excerpts by their [number] in the answer when relevant.\n\nContext:\n{{CONTEXT}}\n\nQuestion: {{QUESTION}}\n\nAnswer:";

#[derive(Clone, Copy)]
pub struct ChunkOptions {
    pub max_chars: NonZeroUsize,
    pub overlap: usize,
    pub prefer_paragraphs: bool,
}

impl Default for ChunkOptions {
    fn default() -> Self {
        Self {
            max_chars: NonZeroUsize::new(1000).expect("nonzero default chunk length"),
            overlap: 200,
            prefer_paragraphs: true,
        }
    }
}

/// Chunk on valid Unicode boundaries, measuring the window in UTF-16 code units.
pub fn chunk_text(text: &str, options: ChunkOptions) -> Result<Vec<String>, Error> {
    if text.len() > MAX_DOCUMENT_BYTES {
        return Err(Error::SizeLimit);
    }
    let limit = options.max_chars.get();
    if text.encode_utf16().count() <= limit {
        return Ok(vec![text.to_owned()]);
    }
    let mut units = 0;
    let mut boundaries: Vec<_> = text
        .char_indices()
        .map(|(byte, character)| {
            let boundary = (byte, units);
            units += character.len_utf16();
            boundary
        })
        .collect();
    boundaries.push((text.len(), units));
    let mut start = 0;
    let mut bytes = 0;
    let mut chunks = Vec::new();
    for _ in 0..MAX_CHUNKS {
        let (start_byte, start_units) = boundaries[start];
        let mut end = boundaries
            .partition_point(|(_, offset)| *offset <= start_units.saturating_add(limit))
            .saturating_sub(1)
            .max(start + 1);
        let end_byte = boundaries[end].0;
        if end_byte < text.len() {
            // A delimiter can begin at the closing position of the UTF-16 window.
            let lookahead = boundaries[(end + 2).min(boundaries.len() - 1)].0;
            let window = &text[start_byte..lookahead];
            let paragraph = options
                .prefer_paragraphs
                .then(|| window.rfind("\n\n"))
                .flatten();
            let sentence = [". ", "! ", "? "]
                .into_iter()
                .filter_map(|punctuation| window.rfind(punctuation))
                .max();
            let past_half = |boundary: &usize| {
                *boundary <= end_byte - start_byte
                    && window[..*boundary].encode_utf16().count() > limit / 2
            };
            let candidate = paragraph
                .filter(past_half)
                .or_else(|| sentence.filter(past_half).map(|point| point + 1));
            if let Some(boundary) = candidate {
                end = boundaries.partition_point(|(byte, _)| *byte < start_byte + boundary);
            }
        }
        let piece = text[start_byte..boundaries[end].0].trim_matches(|character: char| {
            character == '\u{feff}' || (character.is_whitespace() && character != '\u{85}')
        });
        bytes += piece.len();
        if bytes > MAX_CHUNK_BYTES {
            return Err(Error::SizeLimit);
        }
        if !piece.is_empty() {
            chunks.push(piece.to_owned());
        }
        if end + 1 == boundaries.len() {
            return Ok(chunks);
        }
        let overlap_start = boundaries[end].1.saturating_sub(options.overlap);
        start = boundaries
            .partition_point(|(_, offset)| *offset <= overlap_start)
            .saturating_sub(1)
            .max(start + 1);
    }
    Err(Error::SizeLimit)
}

pub struct IndexDocument {
    pub collection: String,
    pub document_id: String,
    pub text: String,
    pub metadata: Map<String, Value>,
    pub chunking: ChunkOptions,
}

pub async fn index_document(
    registry: &Registry,
    input: IndexDocument,
) -> Result<Vec<String>, Error> {
    if input.document_id.is_empty() {
        return Err(Error::InvalidInput);
    }
    let embedder = registry
        .require(EMBEDDINGS)
        .map_err(|_| Error::MissingRetrieval)?;
    let store = registry
        .require(VECTOR_STORE)
        .map_err(|_| Error::MissingRetrieval)?;
    let texts = chunk_text(&input.text, input.chunking)?;
    if texts.is_empty() {
        return Ok(Vec::new());
    }
    let embeddings = embedder
        .embed_documents(&texts)
        .await
        .map_err(|_| Error::RetrievalFailed)?;
    if embeddings.len() != texts.len() {
        return Err(Error::RetrievalFailed);
    }
    let records: Vec<_> = texts
        .into_iter()
        .zip(embeddings)
        .enumerate()
        .map(|(index, (text, embedding))| {
            let mut metadata = input.metadata.clone();
            metadata.insert("document_id".into(), input.document_id.clone().into());
            metadata.insert("chunk_index".into(), index.into());
            Record {
                id: format!("{}::{index}", input.document_id),
                content: Some(text),
                metadata,
                embedding,
            }
        })
        .collect();
    store
        .upsert(&input.collection, &records)
        .await
        .map_err(|_| Error::RetrievalFailed)?;
    Ok(records.into_iter().map(|record| record.id).collect())
}

pub async fn delete_document(
    registry: &Registry,
    collection: &str,
    document_id: &str,
    max_chunks: Option<usize>,
) -> Result<(), Error> {
    let limit = max_chunks.unwrap_or(1000);
    if limit > MAX_CHUNKS {
        return Err(Error::SizeLimit);
    }
    let store = registry
        .require(VECTOR_STORE)
        .map_err(|_| Error::MissingRetrieval)?;
    let ids: Vec<_> = (0..limit)
        .map(|index| format!("{document_id}::{index}"))
        .collect();
    store
        .delete(collection, &ids)
        .await
        .map_err(|_| Error::RetrievalFailed)
}

#[derive(Default)]
pub struct Retrieve {
    pub collection: String,
    pub query: String,
    pub top_k: Option<NonZeroUsize>,
    pub filter: Vec<Filter>,
}

#[derive(Clone, Debug, Serialize)]
pub struct RetrievalHit {
    pub id: String,
    pub text: String,
    pub score: f64,
    #[serde(skip_serializing_if = "Map::is_empty")]
    pub metadata: Map<String, Value>,
}

pub async fn retrieve(registry: &Registry, input: Retrieve) -> Result<Vec<RetrievalHit>, Error> {
    let embedder = registry
        .require(EMBEDDINGS)
        .map_err(|_| Error::MissingRetrieval)?;
    let store = registry
        .require(VECTOR_STORE)
        .map_err(|_| Error::MissingRetrieval)?;
    let embedding = embedder
        .embed_query(input.query)
        .await
        .map_err(|_| Error::RetrievalFailed)?;
    let mut query = Query::new(embedding);
    query.top_k = input.top_k.unwrap_or(TOP_K);
    query.filters = input.filter;
    let hits = store
        .query(&input.collection, &query)
        .await
        .map_err(|_| Error::RetrievalFailed)?;
    Ok(hits
        .into_iter()
        .map(|hit| RetrievalHit {
            id: hit.record.id,
            text: hit.record.content.unwrap_or_default(),
            score: hit.score,
            metadata: hit.record.metadata,
        })
        .collect())
}

#[derive(Default)]
pub struct Ask {
    pub retrieval: Retrieve,
    pub prompt_template: Option<String>,
    pub model: Option<String>,
    pub temperature: Option<f64>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GroundedAnswer {
    pub answer: String,
    pub sources: Vec<RetrievalHit>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub context_tokens: Option<usize>,
}

fn replace_prompt_slot(template: &str, slot: &str, mut value: &str) -> Result<String, Error> {
    if template.len() > MAX_PROMPT_BYTES {
        return Err(Error::SizeLimit);
    }
    let Some((before, after)) = template.split_once(slot) else {
        return Ok(template.to_owned());
    };
    let mut prompt = String::new();
    let mut append = |text: &str| {
        if prompt.len().saturating_add(text.len()) > MAX_PROMPT_BYTES {
            return Err(Error::SizeLimit);
        }
        prompt.push_str(text);
        Ok(())
    };
    append(before)?;
    while let Some((literal, escaped)) = value.split_once('$') {
        append(literal)?;
        let (expansion, remaining) = match escaped.as_bytes().first() {
            Some(b'$') => ("$", &escaped[1..]),
            Some(b'&') => (slot, &escaped[1..]),
            Some(b'\x60') => (before, &escaped[1..]),
            Some(b'\'') => (after, &escaped[1..]),
            _ => ("$", escaped),
        };
        append(expansion)?;
        value = remaining;
    }
    append(value)?;
    append(after)?;
    Ok(prompt)
}

pub async fn answer_question(registry: &Registry, input: Ask) -> Result<GroundedAnswer, Error> {
    let question = input.retrieval.query.clone();
    let sources = retrieve(registry, input.retrieval).await?;
    if sources.is_empty() {
        return Ok(GroundedAnswer {
            answer: "I don't know based on the provided sources.".into(),
            sources,
            context_tokens: None,
        });
    }
    let context = generation::numbered_context(sources.iter().map(|source| source.text.as_str()))?;
    let template = input.prompt_template.as_deref().unwrap_or(DEFAULT_PROMPT);
    let prompt = replace_prompt_slot(template, "{{CONTEXT}}", &context)?;
    let prompt = replace_prompt_slot(&prompt, "{{QUESTION}}", &question)?;
    let chat = generation::provider(registry, None)?;
    let (answer, _) = generation::complete(
        chat.as_ref(),
        Chat {
            messages: vec![generation::user(prompt)],
            temperature: input.temperature.or(Some(0.2)),
            model: input.model,
            ..Chat::default()
        },
        generation::InBandErrors::Ignore,
    )
    .await?;
    let context_tokens = Some((context.encode_utf16().count() + 2) / 4);
    Ok(GroundedAnswer {
        answer,
        sources,
        context_tokens,
    })
}
