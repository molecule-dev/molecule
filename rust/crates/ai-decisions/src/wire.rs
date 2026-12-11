use indexmap::IndexMap;
use molecule_api::ai_decisions::{
    Answer, Confidence, DecisionError, Input, Outcome, Question, State, Usage,
};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use serde_json::json;

use super::profiles::{Limits, Profile, WireImage};

#[derive(Serialize)]
pub(super) struct Request<'a> {
    #[serde(skip_serializing_if = "Option::is_none")]
    model: Option<&'a str>,
    state: &'a State,
    questions: IndexMap<&'a str, WireQuestion<'a>>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    images: Vec<WireImage<'a>>,
}

#[derive(Serialize)]
#[serde(tag = "type", rename_all = "lowercase")]
enum WireQuestion<'a> {
    Choice {
        instructions: &'a str,
        criteria: &'a IndexMap<String, String>,
    },
    Score {
        instructions: &'a str,
        criteria: &'a [String],
    },
    Noul {
        instructions: &'a str,
        #[serde(skip_serializing_if = "IndexMap::is_empty")]
        criteria: IndexMap<&'static str, &'a str>,
    },
}

impl<'a> Request<'a> {
    pub(super) fn from_input(
        input: &'a Input,
        default_model: Option<&'a str>,
        profile: &Profile,
    ) -> Result<Self, DecisionError> {
        let model = profile.model(input.model.as_deref(), default_model);
        validate_options(input.min_confidence, model)?;
        let questions = wire_questions(&input.questions, profile.limits)?;
        let images = profile.images(&input.images, model)?;
        Ok(Self {
            model,
            state: &input.state,
            questions,
            images,
        })
    }
}

pub(super) fn validate_options(
    min_confidence: Option<f64>,
    model: Option<&str>,
) -> Result<(), DecisionError> {
    if min_confidence.is_some_and(|threshold| !(0.0..=1.0).contains(&threshold)) {
        return Err(DecisionError::InvalidThreshold);
    }
    if model.is_some_and(|model| model.trim().is_empty() || model.len() > 128) {
        return Err(DecisionError::InvalidModel);
    }
    Ok(())
}

fn wire_questions(
    questions: &IndexMap<String, Question>,
    limits: Limits,
) -> Result<IndexMap<&str, WireQuestion<'_>>, DecisionError> {
    if questions.is_empty() || questions.len() > limits.max_questions {
        return Err(DecisionError::InvalidQuestions);
    }
    questions
        .iter()
        .map(|(id, question)| {
            if id.trim().is_empty() || id.len() > 128 {
                return Err(DecisionError::InvalidQuestions);
            }
            Ok((id.as_str(), convert_question(question, limits)?))
        })
        .collect()
}

pub(super) fn validate_questions(
    questions: &IndexMap<String, Question>,
) -> Result<(), DecisionError> {
    wire_questions(questions, Limits::STANDARD).map(|_| ())
}

fn convert_question(
    question: &Question,
    limits: Limits,
) -> Result<WireQuestion<'_>, DecisionError> {
    match question {
        Question::Choice {
            instructions,
            criteria,
        } => {
            if instructions.trim().is_empty()
                || !(limits.min_choices..=limits.max_choices).contains(&criteria.len())
                || criteria.keys().any(|key| key.trim().is_empty())
            {
                return Err(DecisionError::InvalidQuestions);
            }
            Ok(WireQuestion::Choice {
                instructions,
                criteria,
            })
        }
        Question::Score {
            instructions,
            criteria,
        } => {
            if instructions.trim().is_empty()
                || !(limits.min_scores..=limits.max_scores).contains(&criteria.len())
            {
                return Err(DecisionError::InvalidQuestions);
            }
            Ok(WireQuestion::Score {
                instructions,
                criteria,
            })
        }
        Question::YesNo {
            instructions,
            criteria,
        } => {
            if instructions.trim().is_empty() {
                return Err(DecisionError::InvalidQuestions);
            }
            let mut wire = IndexMap::new();
            if let Some(criteria) = criteria {
                wire.extend(
                    [
                        ("true", criteria.yes.as_deref()),
                        ("false", criteria.no.as_deref()),
                    ]
                    .into_iter()
                    .filter_map(|(key, value)| {
                        value
                            .filter(|value| !value.is_empty())
                            .map(|value| (key, value))
                    }),
                );
            }
            Ok(WireQuestion::Noul {
                instructions,
                criteria: wire,
            })
        }
    }
}

#[derive(Deserialize)]
pub(super) struct Response {
    model: Option<Value>,
    #[serde(default)]
    answers: IndexMap<String, Value>,
    usage: Option<WireUsage>,
}

#[derive(Deserialize)]
struct WireAnswer {
    choice: Option<Value>,
    score: Option<Value>,
    noul: Option<Value>,
    probabilities: Option<IndexMap<String, Value>>,
}

#[derive(Deserialize)]
struct WireUsage {
    input_tokens: Option<Value>,
    output_tokens: Option<Value>,
}

fn token_count(value: Option<&Value>) -> u64 {
    value
        .and_then(|value| {
            value.as_u64().or_else(|| {
                value
                    .as_f64()
                    .filter(|number| number.is_finite() && *number >= 0.0)
                    .map(|number| number as u64)
            })
        })
        .unwrap_or_default()
}

pub(super) fn decode(
    questions: &IndexMap<String, Question>,
    response: Response,
    threshold: Option<f64>,
) -> Result<Outcome, DecisionError> {
    let answers = questions
        .iter()
        .map(|(id, question)| {
            let raw = response
                .answers
                .get(id)
                .filter(|value| value.is_object())
                .ok_or(DecisionError::InvalidAnswer)?;
            let answer: WireAnswer =
                serde_json::from_value(raw.clone()).map_err(|_| DecisionError::InvalidAnswer)?;
            Ok((id.clone(), decode_answer(question, &answer, threshold)?))
        })
        .collect::<Result<_, DecisionError>>()?;
    let model = response
        .model
        .as_ref()
        .and_then(Value::as_str)
        .map(str::to_owned);
    let usage = response.usage.map(|usage| Usage {
        input_tokens: token_count(usage.input_tokens.as_ref()),
        output_tokens: token_count(usage.output_tokens.as_ref()),
    });
    Ok(Outcome {
        answers,
        model,
        usage,
    })
}

fn decode_answer(
    question: &Question,
    answer: &WireAnswer,
    threshold: Option<f64>,
) -> Result<Answer, DecisionError> {
    match question {
        Question::Choice { criteria, .. } => {
            let probabilities: IndexMap<_, _> = criteria
                .keys()
                .map(|key| (key.clone(), probability(answer, key)))
                .collect();
            let (top, _) = probabilities
                .get_index(max_position(probabilities.values().copied()))
                .ok_or(DecisionError::InvalidAnswer)?;
            let choice = answer
                .choice
                .as_ref()
                .and_then(Value::as_str)
                .filter(|choice| probabilities.contains_key(*choice))
                .unwrap_or(top)
                .to_owned();
            let confidence = Confidence::new(probabilities[&choice], threshold);
            Ok(Answer::Choice {
                choice,
                probabilities,
                confidence,
            })
        }
        Question::Score { criteria, .. } => {
            let probabilities: Vec<_> = (0..criteria.len())
                .map(|index| probability(answer, &index.to_string()))
                .collect();
            let level = max_position(probabilities.iter().copied());
            let score = answer
                .score
                .as_ref()
                .and_then(Value::as_f64)
                .unwrap_or_else(|| {
                    probabilities
                        .iter()
                        .enumerate()
                        .map(|(index, probability)| index as f64 * probability)
                        .sum()
                });
            let confidence = Confidence::new(probabilities[level], threshold);
            Ok(Answer::Score {
                score,
                level,
                probabilities,
                confidence,
            })
        }
        Question::YesNo { .. } => {
            let probability = answer
                .noul
                .as_ref()
                .and_then(Value::as_f64)
                .ok_or(DecisionError::InvalidAnswer)?
                .clamp(0.0, 1.0);
            let confidence = Confidence::new(probability.max(1.0 - probability), threshold);
            Ok(Answer::YesNo {
                probability,
                answer: probability >= 0.5,
                confidence,
            })
        }
    }
}

fn probability(answer: &WireAnswer, key: &str) -> f64 {
    answer
        .probabilities
        .as_ref()
        .and_then(|items| items.get(key))
        .and_then(Value::as_f64)
        .unwrap_or_default()
        .clamp(0.0, 1.0)
}

fn max_position(probabilities: impl IntoIterator<Item = f64>) -> usize {
    let mut top = (0, 0.0);
    for (position, probability) in probabilities.into_iter().enumerate() {
        if probability > top.1 {
            top = (position, probability);
        }
    }
    top.0
}

// Normalize the LLM's numeric estimates, then reuse the SystemOne answer projection.
pub(super) fn decode_llm(
    questions: &IndexMap<String, Question>,
    answers: &IndexMap<String, Value>,
    threshold: Option<f64>,
) -> Result<IndexMap<String, Answer>, DecisionError> {
    questions
        .iter()
        .map(|(id, question)| {
            let raw = answers
                .get(id)
                .and_then(Value::as_object)
                .ok_or(DecisionError::InvalidAnswer)?;
            let mut wire = WireAnswer {
                choice: None,
                score: None,
                noul: None,
                probabilities: None,
            };
            match question {
                Question::Choice { criteria, .. } => {
                    let reported = raw.get("probabilities").and_then(Value::as_object);
                    let values = normalize(
                        criteria
                            .keys()
                            .map(|key| decimal(reported.and_then(|values| values.get(key))))
                            .collect(),
                    );
                    wire.probabilities = Some(
                        criteria
                            .keys()
                            .cloned()
                            .zip(values.into_iter().map(|value| json!(value)))
                            .collect(),
                    );
                }
                Question::Score { criteria, .. } => {
                    let reported = raw.get("probabilities").and_then(Value::as_array);
                    let values = normalize(
                        (0..criteria.len())
                            .map(|index| decimal(reported.and_then(|values| values.get(index))))
                            .collect(),
                    );
                    wire.probabilities = Some(
                        values
                            .into_iter()
                            .enumerate()
                            .map(|(index, value)| (index.to_string(), json!(value)))
                            .collect(),
                    );
                }
                Question::YesNo { .. } => {
                    let value = raw.get("probability").ok_or(DecisionError::InvalidAnswer)?;
                    wire.noul = Some(json!(decimal(Some(value))));
                }
            }
            Ok((id.clone(), decode_answer(question, &wire, threshold)?))
        })
        .collect()
}

fn decimal(value: Option<&Value>) -> f64 {
    let number = value
        .and_then(|value| {
            value
                .as_f64()
                .or_else(|| value.as_str().and_then(|text| text.trim().parse().ok()))
                .or_else(|| value.as_bool().map(|value| f64::from(u8::from(value))))
        })
        .filter(|value| value.is_finite())
        .unwrap_or_default();
    number.clamp(0.0, 1.0)
}

fn normalize(mut values: Vec<f64>) -> Vec<f64> {
    let sum = values.iter().sum::<f64>();
    if sum > 0.0 {
        for value in &mut values {
            *value /= sum;
        }
    } else {
        let uniform = 1.0 / values.len() as f64;
        values.fill(uniform);
    }
    values
}
