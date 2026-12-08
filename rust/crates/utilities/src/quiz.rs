//! Grading for typed question and answer pairs.

use std::collections::{BTreeMap, BTreeSet};
use std::num::NonZeroUsize;

use serde::{Deserialize, Deserializer, Serialize, de::Error as _};
use serde_json::{Map, Value};
use unicode_normalization::UnicodeNormalization;

/// Flags for forgiving text comparison. All are enabled by default.
#[derive(Clone, Copy, Debug, Deserialize, Serialize)]
#[serde(default, rename_all = "camelCase", deny_unknown_fields)]
pub struct TextOptions {
    pub case_insensitive: bool,
    pub trim: bool,
    pub collapse_whitespace: bool,
    pub accent_fold: bool,
}

impl Default for TextOptions {
    fn default() -> Self {
        Self {
            case_insensitive: true,
            trim: true,
            collapse_whitespace: true,
            accent_fold: true,
        }
    }
}

/// Text comparison settings with an optional maximum Levenshtein distance.
#[derive(Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FuzzyOptions {
    #[serde(flatten)]
    pub text: TextOptions,
    pub max_edit_distance: usize,
}

impl<'de> Deserialize<'de> for FuzzyOptions {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let mut fields = Map::<String, Value>::deserialize(deserializer)?;
        let max_edit_distance = fields
            .remove("maxEditDistance")
            .map(serde_json::from_value)
            .transpose()
            .map_err(D::Error::custom)?
            .unwrap_or_default();
        let text = serde_json::from_value(Value::Object(fields)).map_err(D::Error::custom)?;
        Ok(Self {
            text,
            max_edit_distance,
        })
    }
}

/// A selection question with distinct zero-based option indices.
#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MultiChoice {
    pub correct_indices: BTreeSet<usize>,
    pub option_count: NonZeroUsize,
    #[serde(default)]
    pub allow_partial: bool,
}

/// One correct Boolean answer.
#[derive(Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct TrueFalse {
    pub correct: bool,
}

/// Accepted spellings for a free-text answer.
#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TypeAnswer {
    #[serde(deserialize_with = "nonempty_list")]
    pub accepted_answers: Vec<String>,
    #[serde(default, rename = "match")]
    pub comparison: FuzzyOptions,
}

/// Accepted text alternatives for one blank.
#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Blank {
    #[serde(deserialize_with = "nonempty_list")]
    pub accepted_answers: Vec<String>,
}

/// Blanks graded in order with common text comparison settings.
#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct FillBlank {
    #[serde(deserialize_with = "nonempty_list")]
    pub blanks: Vec<Blank>,
    #[serde(default, rename = "match")]
    pub comparison: TextOptions,
    #[serde(
        default,
        deserialize_with = "present",
        skip_serializing_if = "Option::is_none"
    )]
    pub allow_partial: Option<bool>,
}

/// A numeric answer with optional absolute tolerance.
#[derive(Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Numeric {
    pub correct: f64,
    #[serde(default, deserialize_with = "nonnegative_number")]
    pub tolerance: f64,
}

/// Expected pairs from left to right with optional partial credit.
#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Matching {
    pub pairs: BTreeMap<String, String>,
    #[serde(
        default,
        deserialize_with = "present",
        skip_serializing_if = "Option::is_none"
    )]
    pub allow_partial: Option<bool>,
}

/// Common scoring fields and a typed question payload.
#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Question<T> {
    #[serde(
        default,
        deserialize_with = "present",
        skip_serializing_if = "Option::is_none"
    )]
    pub id: Option<String>,
    pub payload: T,
    #[serde(
        default,
        deserialize_with = "present_nonnegative_number",
        skip_serializing_if = "Option::is_none"
    )]
    pub points: Option<f64>,
    #[serde(
        default,
        deserialize_with = "present_nonnegative_number",
        skip_serializing_if = "Option::is_none"
    )]
    pub time_limit_ms: Option<f64>,
}

/// Wire representation that selects the payload by its kind.
#[derive(Debug, Deserialize, Serialize)]
#[serde(tag = "kind", rename_all = "kebab-case")]
pub enum QuestionSpec {
    MultiChoice(Question<MultiChoice>),
    TrueFalse(Question<TrueFalse>),
    TypeAnswer(Question<TypeAnswer>),
    FillBlank(Question<FillBlank>),
    Numeric(Question<Numeric>),
    Matching(Question<Matching>),
}

/// Inputs for the optional speed bonus.
#[derive(Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Options {
    #[serde(
        default,
        deserialize_with = "present_nonnegative_number",
        skip_serializing_if = "Option::is_none"
    )]
    pub elapsed_ms: Option<f64>,
    #[serde(
        default,
        deserialize_with = "present_nonnegative_number",
        skip_serializing_if = "Option::is_none"
    )]
    pub speed_bonus_max_factor: Option<f64>,
}

/// Validate stored results, which may omit an explanation or use an application-defined key.
#[derive(Debug, Deserialize, PartialEq, Serialize)]
#[serde(deny_unknown_fields)]
pub struct GradeResult {
    pub is_correct: bool,
    #[serde(deserialize_with = "nonnegative_number")]
    pub points_earned: f64,
    #[serde(
        default,
        deserialize_with = "present",
        skip_serializing_if = "Option::is_none"
    )]
    pub explanation: Option<String>,
}

fn present<'de, D: Deserializer<'de>, T: Deserialize<'de>>(
    deserializer: D,
) -> Result<Option<T>, D::Error> {
    T::deserialize(deserializer).map(Some)
}

fn present_nonnegative_number<'de, D: Deserializer<'de>>(
    deserializer: D,
) -> Result<Option<f64>, D::Error> {
    nonnegative_number(deserializer).map(Some)
}

fn nonnegative_number<'de, D: Deserializer<'de>>(deserializer: D) -> Result<f64, D::Error> {
    let value = f64::deserialize(deserializer)?;
    if value.is_finite() && value >= 0.0 {
        Ok(value)
    } else {
        Err(D::Error::custom("expected a finite nonnegative number"))
    }
}

fn nonempty_list<'de, D: Deserializer<'de>, T: Deserialize<'de>>(
    deserializer: D,
) -> Result<Vec<T>, D::Error> {
    let values = Vec::deserialize(deserializer)?;
    if values.is_empty() {
        Err(D::Error::custom("expected at least one entry"))
    } else {
        Ok(values)
    }
}

/// Stable keys for applications to translate when displaying feedback.
#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Explanation {
    Correct,
    Incorrect,
    Partial,
    #[serde(rename = "correct.fuzzy")]
    Fuzzy,
    #[serde(rename = "numeric.invalid")]
    InvalidNumber,
    #[serde(rename = "numeric.outOfTolerance")]
    OutOfTolerance,
}

/// The portion of available points earned by one answer.
#[derive(Clone, Copy, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GradedAnswer {
    pub is_correct: bool,
    pub fraction: f64,
    pub explanation: Explanation,
}

/// Final score with the public Molecule result fields.
#[derive(Debug, Deserialize, PartialEq, Serialize)]
pub struct Grade {
    pub is_correct: bool,
    pub points_earned: f64,
    pub explanation: Explanation,
}

/// Implemented by each question kind for its corresponding answer type.
pub trait Grading {
    type Answer: ?Sized;
    fn grade(&self, answer: &Self::Answer) -> GradedAnswer;
}

const FULL: GradedAnswer = GradedAnswer {
    is_correct: true,
    fraction: 1.0,
    explanation: Explanation::Correct,
};
const ZERO: GradedAnswer = GradedAnswer {
    is_correct: false,
    fraction: 0.0,
    explanation: Explanation::Incorrect,
};

/// Grade a question against the kind's required answer type.
pub fn grade_answer<P: Grading>(
    question: &Question<P>,
    answer: &P::Answer,
    options: &Options,
) -> Grade {
    let graded = question.payload.grade(answer);
    let bonus = if graded.fraction > 0.0 {
        speed_factor(
            options.elapsed_ms,
            question.time_limit_ms,
            options.speed_bonus_max_factor.unwrap_or(0.5),
        )
    } else {
        1.0
    };
    Grade {
        is_correct: graded.is_correct,
        points_earned: question.points.unwrap_or(1.0) * graded.fraction * bonus,
        explanation: graded.explanation,
    }
}

impl QuestionSpec {
    /// Decode and grade a wire answer according to this question's kind.
    pub fn grade_json(&self, answer: Value, options: &Options) -> Result<Grade, serde_json::Error> {
        Ok(match self {
            Self::MultiChoice(question) => {
                let answer: Vec<f64> = serde_json::from_value(answer)?;
                grade_answer(question, &answer, options)
            }
            Self::TrueFalse(question) => {
                grade_answer(question, &serde_json::from_value(answer)?, options)
            }
            Self::TypeAnswer(question) => {
                let answer: String = serde_json::from_value(answer)?;
                grade_answer(question, &answer, options)
            }
            Self::FillBlank(question) => {
                let answer: Vec<String> = serde_json::from_value(answer)?;
                grade_answer(question, &answer, options)
            }
            Self::Numeric(question) => {
                grade_answer(question, &serde_json::from_value(answer)?, options)
            }
            Self::Matching(question) => {
                grade_answer(question, &serde_json::from_value(answer)?, options)
            }
        })
    }
}

/// Compute the multiplicative bonus for a timed answer.
pub fn speed_factor(elapsed: Option<f64>, time_limit: Option<f64>, max_factor: f64) -> f64 {
    let (Some(elapsed), Some(limit)) = (elapsed, time_limit) else {
        return 1.0;
    };
    if !elapsed.is_finite()
        || !limit.is_finite()
        || limit <= 0.0
        || !max_factor.is_finite()
        || max_factor <= 0.0
    {
        return 1.0;
    }
    1.0 + max_factor * (1.0 - elapsed.max(0.0) / limit).max(0.0)
}

impl Grading for MultiChoice {
    type Answer = [f64];

    fn grade(&self, answer: &[f64]) -> GradedAnswer {
        let selected = answer
            .iter()
            .filter(|&&value| {
                value >= 0.0 && value.fract() == 0.0 && value < self.option_count.get() as f64
            })
            .map(|&number| number as usize)
            .collect::<BTreeSet<_>>();
        let correct = selected.intersection(&self.correct_indices).count();
        let incorrect = selected.len() - correct;
        if correct == self.correct_indices.len() && incorrect == 0 {
            return FULL;
        }
        if !self.allow_partial || correct == 0 {
            return ZERO;
        }
        let incorrect_count = self
            .option_count
            .get()
            .saturating_sub(self.correct_indices.len())
            .max(1);
        partial(
            correct as f64 / self.correct_indices.len() as f64
                - incorrect as f64 / incorrect_count as f64,
        )
    }
}

impl Grading for TrueFalse {
    type Answer = bool;

    fn grade(&self, answer: &bool) -> GradedAnswer {
        if self.correct == *answer { FULL } else { ZERO }
    }
}

impl Grading for TypeAnswer {
    type Answer = str;

    fn grade(&self, answer: &str) -> GradedAnswer {
        let submitted = normalize_text(answer, &self.comparison.text);
        if submitted.is_empty() {
            return ZERO;
        }
        let accepted = self
            .accepted_answers
            .iter()
            .map(|value| normalize_text(value, &self.comparison.text))
            .collect::<Vec<_>>();
        if accepted.contains(&submitted) {
            return FULL;
        }
        let distance = self.comparison.max_edit_distance;
        if distance > 0
            && accepted
                .iter()
                .any(|answer| edit_distance(answer, &submitted) <= distance)
        {
            return GradedAnswer {
                explanation: Explanation::Fuzzy,
                ..FULL
            };
        }
        ZERO
    }
}

impl Grading for FillBlank {
    type Answer = [String];

    fn grade(&self, answer: &[String]) -> GradedAnswer {
        let correct = self
            .blanks
            .iter()
            .zip(answer)
            .filter(|(blank, submitted)| {
                let submitted = normalize_text(submitted, &self.comparison);
                !submitted.is_empty()
                    && blank
                        .accepted_answers
                        .iter()
                        .any(|accepted| normalize_text(accepted, &self.comparison) == submitted)
            })
            .count();
        proportional(
            correct,
            self.blanks.len(),
            self.allow_partial.unwrap_or(true),
        )
    }
}

impl Grading for Numeric {
    type Answer = f64;

    fn grade(&self, answer: &f64) -> GradedAnswer {
        if !answer.is_finite() {
            return GradedAnswer {
                explanation: Explanation::InvalidNumber,
                ..ZERO
            };
        }
        if (answer - self.correct).abs() <= self.tolerance {
            FULL
        } else {
            GradedAnswer {
                explanation: Explanation::OutOfTolerance,
                ..ZERO
            }
        }
    }
}

impl Grading for Matching {
    type Answer = BTreeMap<String, String>;

    fn grade(&self, answer: &Self::Answer) -> GradedAnswer {
        let matches = self
            .pairs
            .iter()
            .filter(|(key, value)| answer.get(*key) == Some(*value))
            .count();
        proportional(
            matches,
            self.pairs.len(),
            self.allow_partial.unwrap_or(true),
        )
    }
}

fn proportional(correct: usize, total: usize, allow_partial: bool) -> GradedAnswer {
    if correct == total {
        return FULL;
    }
    if correct == 0 || !allow_partial {
        return ZERO;
    }
    partial(correct as f64 / total as f64)
}

fn partial(fraction: f64) -> GradedAnswer {
    if fraction <= 0.0 {
        ZERO
    } else if fraction >= 1.0 {
        FULL
    } else {
        GradedAnswer {
            is_correct: false,
            fraction,
            explanation: Explanation::Partial,
        }
    }
}

/// Normalize text using the same flag defaults as the API grader.
pub fn normalize_text(input: &str, options: &TextOptions) -> String {
    let input = if options.trim {
        input.trim_matches(js_whitespace)
    } else {
        input
    };
    let mut result = if options.collapse_whitespace {
        let mut output = String::new();
        let mut space = false;
        for character in input.chars() {
            if js_whitespace(character) {
                if !space {
                    output.push(' ');
                }
                space = true;
            } else {
                output.push(character);
                space = false;
            }
        }
        output
    } else {
        input.to_owned()
    };
    if options.case_insensitive {
        result = result.to_lowercase();
    }
    if options.accent_fold {
        result = result
            .nfd()
            .filter(|character| !matches!(character, '\u{0300}'..='\u{036f}'))
            .collect();
    }
    result
}

fn js_whitespace(character: char) -> bool {
    character == '\u{feff}' || (character != '\u{0085}' && character.is_whitespace())
}

/// Levenshtein distance over UTF-16 code units, as used by the API.
pub fn edit_distance(first: &str, second: &str) -> usize {
    let mut first = first.encode_utf16().collect::<Vec<_>>();
    let mut second = second.encode_utf16().collect::<Vec<_>>();
    if first.len() < second.len() {
        std::mem::swap(&mut first, &mut second);
    }
    let mut previous = (0..=second.len()).collect::<Vec<_>>();
    let mut current = vec![0; previous.len()];
    for (row, left) in first.into_iter().enumerate() {
        current[0] = row + 1;
        for (column, right) in second.iter().enumerate() {
            current[column + 1] = (previous[column + 1] + 1)
                .min(current[column] + 1)
                .min(previous[column] + usize::from(left != *right));
        }
        std::mem::swap(&mut previous, &mut current);
    }
    previous[second.len()]
}
