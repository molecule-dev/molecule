use std::{future::pending, time::Duration};

use async_trait::async_trait;
use base64::{Engine, engine::general_purpose::STANDARD};
use http::{Method, header};
use indexmap::IndexMap;
use molecule_api::{
    ai_decisions::{
        Answer, DecisionError, DecisionsProvider, Image, Input, Outcome, Question, State,
    },
    secrets::Definitions,
};
use molecule_api_http::{
    ServiceClient,
    hosted_services::{
        DEFAULT_SERVICES_URL, is_service_key, project_key_definition, secure_services_endpoint,
    },
    json, send,
};
use serde::{Deserialize, Serialize};
use url::Url;

use super::wire::{validate_options, validate_questions};
use crate::configured_env;

const MAX_STATE_CHARS: usize = 100_000;
const MAX_STATE_JSON_BYTES: usize = 200_000;
const MAX_QUESTIONS: usize = 10;
const MAX_IMAGES: usize = 3;
const MAX_IMAGE_BYTES: usize = 2 * 1024 * 1024;

pub struct HostedOptions {
    pub endpoint: String,
    pub timeout: Duration,
}

impl Default for HostedOptions {
    fn default() -> Self {
        Self {
            endpoint: DEFAULT_SERVICES_URL.to_owned(),
            timeout: Duration::from_secs(30),
        }
    }
}

pub struct Hosted {
    client: ServiceClient,
    authenticated: bool,
}

impl Hosted {
    pub const DEFAULT_SERVICES_URL: &'static str = DEFAULT_SERVICES_URL;
    pub const MAX_STATE_CHARS: usize = MAX_STATE_CHARS;
    pub const MAX_STATE_JSON_BYTES: usize = MAX_STATE_JSON_BYTES;
    pub const MAX_QUESTIONS: usize = MAX_QUESTIONS;
    pub const MAX_IMAGES: usize = MAX_IMAGES;
    pub const MAX_IMAGE_BYTES: usize = MAX_IMAGE_BYTES;

    pub fn register_secrets(definitions: &Definitions) {
        definitions.register(project_key_definition());
    }

    pub fn new(key: Option<&str>, options: HostedOptions) -> Result<Self, DecisionError> {
        let trimmed = options.endpoint.trim_end_matches('/');
        let endpoint = Url::parse(trimmed).map_err(|_| DecisionError::Configuration)?;
        if !secure_services_endpoint(&endpoint) {
            return Err(DecisionError::Configuration);
        }
        let credential = key
            .filter(|key| !key.trim().is_empty())
            .map(|key| (header::AUTHORIZATION, format!("Bearer {key}")));
        let authenticated = credential.is_some();
        let client = ServiceClient::new(endpoint.as_str(), credential, options.timeout)?;
        Ok(Self {
            client,
            authenticated,
        })
    }

    pub fn from_env() -> Result<Self, DecisionError> {
        let options = HostedOptions {
            endpoint: configured_env("MOLECULE_SERVICES_URL")
                .unwrap_or_else(|| DEFAULT_SERVICES_URL.to_owned()),
            ..HostedOptions::default()
        };
        Self::new(configured_env("MOLECULE_API_KEY").as_deref(), options)
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Request<'a> {
    state: &'a State,
    questions: &'a IndexMap<String, Question>,
    #[serde(skip_serializing_if = "<[Image]>::is_empty")]
    images: &'a [Image],
    #[serde(skip_serializing_if = "Option::is_none")]
    min_confidence: Option<f64>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Refusal {
    error_key: Option<String>,
}

#[async_trait]
impl DecisionsProvider for Hosted {
    fn name(&self) -> &str {
        "molecule"
    }

    async fn decide(&self, input: Input) -> Result<Outcome, DecisionError> {
        validate_limits(&input)?;
        if !self.authenticated {
            return Err(service(401, "hostedServices.error.tokenInvalid"));
        }
        let request = Request {
            state: &input.state,
            questions: &input.questions,
            images: &input.images,
            min_confidence: input.min_confidence,
        };
        let request = self
            .client
            .request(Method::POST, &["ai-decisions", "decide"])?
            .json(&request);
        let operation = async {
            let response = send(request).await?;
            let status = response.status();
            if !status.is_success() {
                let refusal = json::<Refusal>(response).await.ok();
                return Err(DecisionError::Service {
                    status: status.as_u16(),
                    key: refusal
                        .and_then(|error| error.error_key)
                        .filter(|key| is_service_key(key)),
                });
            }
            let outcome: Outcome = json(response)
                .await
                .map_err(|_| DecisionError::InvalidAnswer)?;
            validate_result(&input.questions, &outcome)?;
            Ok(outcome)
        };
        let cancelled = async {
            if let Some(token) = &input.cancellation {
                token.cancelled().await;
            } else {
                pending::<()>().await;
            }
        };
        tokio::select! {
            biased;
            () = cancelled => Err(DecisionError::Cancelled),
            result = operation => result,
        }
    }
}

fn validate_limits(input: &Input) -> Result<(), DecisionError> {
    let too_long = match &input.state {
        State::Text(text) => text.encode_utf16().count() > MAX_STATE_CHARS,
        state => {
            serde_json::to_vec(state)
                .map_err(|_| DecisionError::RequestTooLarge)?
                .len()
                > MAX_STATE_JSON_BYTES
        }
    };
    if too_long
        || input.questions.len() > MAX_QUESTIONS
        || input.images.len() > MAX_IMAGES
        || input.images.iter().any(|image| {
            image.data.len()
                > base64::encoded_len(MAX_IMAGE_BYTES, true).expect("bounded image limit")
        })
    {
        return Err(service(413, "hostedServices.error.inputTooLarge"));
    }
    for image in &input.images {
        if !image.mime_type.starts_with("image/") || image.data.is_empty() {
            return Err(service(400, "hostedServices.error.invalidInput"));
        }
        let bytes = STANDARD
            .decode(&image.data)
            .map_err(|_| service(400, "hostedServices.error.invalidInput"))?;
        if bytes.len() > MAX_IMAGE_BYTES {
            return Err(service(413, "hostedServices.error.inputTooLarge"));
        }
    }
    validate_options(input.min_confidence, None)
        .and_then(|()| validate_questions(&input.questions))
        .map_err(|_| service(400, "hostedServices.error.invalidInput"))
}

fn validate_result(
    questions: &IndexMap<String, Question>,
    outcome: &Outcome,
) -> Result<(), DecisionError> {
    if outcome.answers.len() != questions.len() {
        return Err(DecisionError::InvalidAnswer);
    }
    for (id, question) in questions {
        let valid = match (question, outcome.answers.get(id)) {
            (
                Question::Choice { criteria, .. },
                Some(Answer::Choice {
                    choice,
                    probabilities,
                    confidence,
                }),
            ) => {
                criteria.contains_key(choice)
                    && criteria.len() == probabilities.len()
                    && criteria.keys().all(|key| {
                        probabilities
                            .get(key)
                            .copied()
                            .is_some_and(unit_probability)
                    })
                    && unit_probability(confidence.confidence)
            }
            (
                Question::Score { criteria, .. },
                Some(Answer::Score {
                    score,
                    level,
                    probabilities,
                    confidence,
                }),
            ) => {
                *level < criteria.len()
                    && (0.0..=criteria.len().saturating_sub(1) as f64).contains(score)
                    && criteria.len() == probabilities.len()
                    && probabilities.iter().copied().all(unit_probability)
                    && unit_probability(confidence.confidence)
            }
            (
                Question::YesNo { .. },
                Some(Answer::YesNo {
                    probability,
                    answer,
                    confidence,
                }),
            ) => {
                unit_probability(*probability)
                    && *answer == (*probability >= 0.5)
                    && unit_probability(confidence.confidence)
            }
            _ => false,
        };
        if !valid {
            return Err(DecisionError::InvalidAnswer);
        }
    }
    Ok(())
}

fn unit_probability(value: f64) -> bool {
    (0.0..=1.0).contains(&value)
}

fn service(status: u16, key: &str) -> DecisionError {
    DecisionError::Service {
        status,
        key: Some(key.to_owned()),
    }
}
