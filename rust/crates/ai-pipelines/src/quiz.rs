use std::{
    collections::{BTreeMap, BTreeSet},
    num::NonZeroUsize,
};

use molecule_api::bond::Registry;
use serde::{Deserialize, Serialize};

use crate::{Error, InBandErrors, collect_chat, model_json};

const GENERATE: &str = "Generate a quiz from the following source material.\n\nRequirements:\n- {{COUNT}} questions\n- Question types: {{TYPES}}\n- Difficulty: {{DIFFICULTY}}\n- Each question must be answerable from the source\n\nReturn ONLY a JSON object:\n{\n  \"source_summary\": \"1-2 sentence summary of the material\",\n  \"questions\": [\n    {\n      \"id\": \"q1\",\n      \"type\": \"multiple_choice\",\n      \"prompt\": \"...\",\n      \"options\": [\"A\", \"B\", \"C\", \"D\"],\n      \"answer\": \"B\",\n      \"explanation\": \"...\",\n      \"difficulty\": \"medium\"\n    }\n  ]\n}\n\nSource:\n{{SOURCE}}";
const GRADE: &str = "Grade these student responses against the answer key.\n\nFor each response:\n- \"correct\" — boolean\n- \"score\" — 0..1 (partial credit for short_answer if substantively correct but not exact)\n- \"feedback\" — 1-2 sentences explaining the grade\n\nReturn ONLY a JSON array:\n[{\"question_id\": \"q1\", \"submitted\": \"...\", \"correct\": true, \"score\": 1.0, \"feedback\": \"...\"}]\n\nAnswer key:\n{{ANSWER_KEY}}\n\nStudent responses:\n{{RESPONSES}}";

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum QuestionType {
    MultipleChoice,
    TrueFalse,
    ShortAnswer,
    FillInTheBlank,
}

impl QuestionType {
    fn as_str(self) -> &'static str {
        match self {
            Self::MultipleChoice => "multiple_choice",
            Self::TrueFalse => "true_false",
            Self::ShortAnswer => "short_answer",
            Self::FillInTheBlank => "fill_in_the_blank",
        }
    }
}

#[derive(Clone, Copy, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Difficulty {
    Easy,
    #[default]
    Medium,
    Hard,
}

impl Difficulty {
    fn as_str(self) -> &'static str {
        match self {
            Self::Easy => "easy",
            Self::Medium => "medium",
            Self::Hard => "hard",
        }
    }
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct Question {
    pub id: String,
    #[serde(rename = "type")]
    pub kind: QuestionType,
    pub prompt: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub options: Option<Vec<String>>,
    pub answer: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub explanation: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub difficulty: Option<Difficulty>,
}

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
pub struct Quiz {
    pub questions: Vec<Question>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source_summary: Option<String>,
}

#[derive(Default)]
pub struct Generate {
    pub source: String,
    pub question_count: Option<NonZeroUsize>,
    pub types: Option<Vec<QuestionType>>,
    pub difficulty: Difficulty,
    pub model: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct Response {
    pub question_id: String,
    pub submitted: String,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct GradedResponse {
    pub question_id: String,
    pub submitted: String,
    pub correct: bool,
    pub score: f64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub feedback: Option<String>,
}

#[derive(Debug, Serialize)]
pub struct Grade {
    pub responses: Vec<GradedResponse>,
    pub total: usize,
    pub earned: f64,
    pub percentage: u32,
}

pub async fn generate(registry: &Registry, opts: Generate) -> Result<Quiz, Error> {
    let count = opts.question_count.map_or(5, NonZeroUsize::get);
    let types = opts
        .types
        .unwrap_or_else(|| vec![QuestionType::MultipleChoice, QuestionType::ShortAnswer]);
    if count > 100 || opts.source.trim().is_empty() || types.is_empty() {
        return Err(Error::InvalidInput);
    }
    let names = types
        .iter()
        .map(|kind| kind.as_str())
        .collect::<Vec<_>>()
        .join(", ");
    let prompt = GENERATE
        .replacen("{{COUNT}}", &count.to_string(), 1)
        .replacen("{{TYPES}}", &names, 1)
        .replacen("{{DIFFICULTY}}", opts.difficulty.as_str(), 1)
        .replacen("{{SOURCE}}", &opts.source, 1);
    let raw = collect_chat(registry, prompt, opts.model, 0.3, InBandErrors::Ignore).await?;
    let quiz: Quiz = model_json(&raw).unwrap_or_default();
    let mut ids = BTreeSet::new();
    if quiz.questions.len() > count
        || quiz.questions.iter().any(|question| {
            question.id.trim().is_empty()
                || question.prompt.trim().is_empty()
                || question.answer.trim().is_empty()
                || !ids.insert(question.id.as_str())
                || !types.contains(&question.kind)
                || question.kind == QuestionType::MultipleChoice
                    && !question
                        .options
                        .as_ref()
                        .is_some_and(|options| options.contains(&question.answer))
        })
    {
        return Err(Error::InvalidOutput);
    }
    Ok(quiz)
}

pub async fn grade(
    registry: &Registry,
    quiz: &Quiz,
    responses: &[Response],
    model: Option<String>,
) -> Result<Grade, Error> {
    let ids: BTreeSet<_> = quiz
        .questions
        .iter()
        .map(|question| question.id.as_str())
        .collect();
    let submitted: BTreeMap<_, _> = responses
        .iter()
        .map(|response| (response.question_id.as_str(), response.submitted.as_str()))
        .collect();
    if ids.len() != quiz.questions.len()
        || submitted.len() != responses.len()
        || !submitted.keys().all(|id| ids.contains(id))
    {
        return Err(Error::InvalidInput);
    }
    #[derive(Serialize)]
    struct AnswerKey<'a> {
        id: &'a str,
        #[serde(rename = "type")]
        kind: QuestionType,
        prompt: &'a str,
        answer: &'a str,
        #[serde(skip_serializing_if = "Option::is_none")]
        options: Option<&'a [String]>,
    }
    let questions = quiz
        .questions
        .iter()
        .map(|question| AnswerKey {
            id: &question.id,
            kind: question.kind,
            prompt: &question.prompt,
            answer: &question.answer,
            options: question.options.as_deref(),
        })
        .collect::<Vec<_>>();
    let key = serde_json::to_string_pretty(&questions).map_err(|_| Error::InvalidInput)?;
    let submissions = serde_json::to_string_pretty(responses).map_err(|_| Error::InvalidInput)?;
    let (before, after) = GRADE
        .split_once("{{ANSWER_KEY}}")
        .expect("known answer key marker");
    let after = after.replacen("{{RESPONSES}}", &submissions, 1);
    let prompt = format!("{before}{key}{after}");
    let raw = collect_chat(registry, prompt, model, 0.3, InBandErrors::Ignore).await?;
    let graded: Vec<GradedResponse> = model_json(&raw).unwrap_or_default();
    let mut seen = BTreeSet::new();
    if graded.iter().any(|response| {
        submitted.get(response.question_id.as_str()).copied() != Some(response.submitted.as_str())
            || !seen.insert(response.question_id.as_str())
            || !(0.0..=1.0).contains(&response.score)
    }) {
        return Err(Error::InvalidOutput);
    }
    let total = quiz.questions.len();
    let earned: f64 = graded.iter().map(|response| response.score).sum();
    let percentage = if total == 0 {
        0
    } else {
        (earned / total as f64 * 100.0).round() as u32
    };
    Ok(Grade {
        responses: graded,
        total,
        earned: (earned * 100.0).round() / 100.0,
        percentage,
    })
}
