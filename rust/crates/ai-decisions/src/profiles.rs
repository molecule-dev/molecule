use std::time::Duration;

use base64::{Engine, engine::general_purpose::STANDARD};
use molecule_api::ai_decisions::{DecisionError, Image};
use serde::Serialize;

use crate::{Config, SystemOne};

const MIB: usize = 1024 * 1024;
const SYSTEM_ONE: &[&str] = &["v1", "systemone"];

#[derive(Clone, Copy)]
pub(super) struct Limits {
    pub max_questions: usize,
    pub min_choices: usize,
    pub max_choices: usize,
    pub min_scores: usize,
    pub max_scores: usize,
}

impl Limits {
    pub const STANDARD: Self = Self {
        max_questions: 64,
        min_choices: 2,
        max_choices: 64,
        min_scores: 2,
        max_scores: 64,
    };
}

#[derive(Clone, Copy, Eq, PartialEq)]
pub enum LiquidTarget {
    Hosted,
    SelfHosted,
}

#[derive(Clone, Copy)]
enum ImageWire {
    None,
    Intern,
    Jeff,
    Liquid,
}

pub(super) struct Profile {
    pub name: &'static str,
    pub path: &'static [&'static str],
    pub max_request_bytes: usize,
    pub limits: Limits,
    wire: ImageWire,
}

impl Profile {
    pub fn standard(name: &'static str) -> Self {
        Self {
            name,
            path: SYSTEM_ONE,
            max_request_bytes: 512 * 1024,
            limits: Limits::STANDARD,
            wire: ImageWire::None,
        }
    }

    pub fn model<'a>(
        &self,
        requested: Option<&'a str>,
        configured: Option<&'a str>,
    ) -> Option<&'a str> {
        match self.name {
            "intern-decision" => None,
            "jeff" | "kev" => requested.filter(|model| !model.is_empty()).or(configured),
            _ => requested.or(configured),
        }
    }

    pub fn images<'a>(
        &self,
        images: &'a [Image],
        model: Option<&str>,
    ) -> Result<Vec<WireImage<'a>>, DecisionError> {
        if images.is_empty() {
            return Ok(Vec::new());
        }
        let (max_count, max_item, max_total) = match self.wire {
            ImageWire::None => return Err(DecisionError::ImagesUnsupported),
            ImageWire::Intern => (8, 12 * MIB, 32 * MIB),
            ImageWire::Jeff => (4, 12 * MIB, 32 * MIB),
            ImageWire::Liquid if model == Some("d1:free") => {
                return Err(DecisionError::ImagesUnsupported);
            }
            ImageWire::Liquid => (8, 12 * MIB, 32 * MIB),
        };
        if images.len() > max_count {
            return Err(DecisionError::RequestTooLarge);
        }
        let mut bytes = 0;
        let mut wire = Vec::with_capacity(images.len());
        for image in images {
            let mime_type = image.mime_type.as_str();
            if !(matches!(mime_type, "image/png" | "image/jpeg" | "image/webp")
                || mime_type == "image/gif" && !matches!(self.wire, ImageWire::Jeff))
            {
                return Err(DecisionError::ImagesUnsupported);
            }
            let limit =
                base64::encoded_len(max_item, true).expect("bounded SystemOne image capacity");
            if image.data.len() > limit {
                return Err(DecisionError::RequestTooLarge);
            }
            let data = STANDARD
                .decode(&image.data)
                .map_err(|_| DecisionError::ImagesUnsupported)?;
            if data.is_empty() {
                return Err(DecisionError::ImagesUnsupported);
            }
            bytes += data.len();
            if data.len() > max_item || bytes > max_total {
                return Err(DecisionError::RequestTooLarge);
            }
            wire.push(match self.wire {
                ImageWire::Intern => WireImage::Intern {
                    mime_type,
                    data: &image.data,
                },
                ImageWire::Jeff => {
                    WireImage::Jeff(format!("data:{mime_type};base64,{}", image.data))
                }
                ImageWire::Liquid => WireImage::Liquid {
                    content_type: mime_type,
                    base64: &image.data,
                },
                ImageWire::None => return Err(DecisionError::ImagesUnsupported),
            });
        }
        Ok(wire)
    }
}

#[derive(Serialize)]
#[serde(untagged)]
pub(super) enum WireImage<'a> {
    Intern {
        #[serde(rename = "type")]
        mime_type: &'a str,
        data: &'a str,
    },
    Jeff(String),
    Liquid {
        content_type: &'a str,
        base64: &'a str,
    },
}

impl Config {
    pub fn intern_decision() -> Self {
        Self {
            endpoint: "http://127.0.0.1:7860".into(),
            ..Self::laya()
        }
    }

    pub fn jeff() -> Self {
        Self {
            model: Some("jeff-latest".into()),
            ..Self::laya()
        }
    }

    pub fn kev() -> Self {
        Self {
            endpoint: "http://localhost:8008".into(),
            model: Some("kev-latest".into()),
            timeout: Duration::from_secs(120),
            ..Self::laya()
        }
    }

    pub fn liquid_d1(target: LiquidTarget) -> Self {
        let endpoint = match target {
            LiquidTarget::Hosted => "https://api.liquid.ai",
            LiquidTarget::SelfHosted => "http://localhost:8080",
        };
        Self {
            endpoint: endpoint.into(),
            model: Some("d1".into()),
            timeout: Duration::from_secs(30),
            ..Self::laya()
        }
    }
}

impl SystemOne {
    pub fn intern_decision_from_env() -> Result<Self, DecisionError> {
        Self::intern_decision(environment(
            Config::intern_decision(),
            "INTERN_DECISION_URL",
            "INTERN_DECISION_API_KEY",
        ))
    }

    pub fn jeff_from_env() -> Result<Self, DecisionError> {
        Self::jeff(
            environment(Config::jeff(), "JEFF_URL", "JEFF_API_KEY"),
            None,
        )
    }

    pub fn kev_from_env() -> Result<Self, DecisionError> {
        Self::kev(environment(Config::kev(), "KEV_URL", "KEV_API_KEY"), None)
    }

    pub fn liquid_d1_from_env() -> Result<Self, DecisionError> {
        let target = if configured("LIQUID_DECISIONS_URL").is_some() {
            LiquidTarget::SelfHosted
        } else {
            LiquidTarget::Hosted
        };
        let endpoint = if target == LiquidTarget::Hosted {
            "LIQUID_BASE_URL"
        } else {
            "LIQUID_DECISIONS_URL"
        };
        Self::liquid_d1(
            environment(Config::liquid_d1(target), endpoint, "LIQUID_API_KEY"),
            target,
        )
    }

    pub fn intern_decision(config: Config) -> Result<Self, DecisionError> {
        Self::new(
            Profile {
                path: &["v1", "decisions"],
                max_request_bytes: 44 * MIB,
                wire: ImageWire::Intern,
                limits: Limits {
                    max_questions: 16,
                    min_choices: 1,
                    max_choices: 62,
                    min_scores: 1,
                    max_scores: 62,
                },
                ..Profile::standard("intern-decision")
            },
            config,
        )
    }

    pub fn jeff(config: Config, max_choices: Option<usize>) -> Result<Self, DecisionError> {
        let max_choices = max_choices.unwrap_or(26);
        validate_choice_limit(max_choices)?;
        Self::new(
            Profile {
                max_request_bytes: 44 * MIB,
                wire: ImageWire::Jeff,
                limits: Limits {
                    min_choices: 1,
                    max_choices,
                    max_scores: 10,
                    ..Limits::STANDARD
                },
                ..Profile::standard("jeff")
            },
            config,
        )
    }

    pub fn kev(config: Config, max_options: Option<usize>) -> Result<Self, DecisionError> {
        let max_options = max_options.unwrap_or(255);
        validate_choice_limit(max_options)?;
        Self::new(
            Profile {
                limits: Limits {
                    min_choices: 1,
                    max_choices: max_options,
                    min_scores: 1,
                    max_scores: max_options,
                    ..Limits::STANDARD
                },
                ..Profile::standard("kev")
            },
            config,
        )
    }

    pub fn liquid_d1(config: Config, target: LiquidTarget) -> Result<Self, DecisionError> {
        let (path, max_request_bytes): (&[&str], _) = match target {
            LiquidTarget::Hosted => {
                if config
                    .api_key
                    .as_deref()
                    .is_none_or(|key| key.trim().is_empty())
                {
                    return Err(DecisionError::MissingApiKey);
                }
                (&["decisions", "v1", "systemone"], 4_500_000)
            }
            LiquidTarget::SelfHosted => (SYSTEM_ONE, 44 * MIB),
        };
        Self::new(
            Profile {
                path,
                max_request_bytes,
                wire: ImageWire::Liquid,
                limits: Limits {
                    min_choices: 1,
                    max_choices: 255,
                    max_scores: 10,
                    ..Limits::STANDARD
                },
                ..Profile::standard("liquid-d1")
            },
            config,
        )
    }
}

fn environment(mut config: Config, endpoint: &str, api_key: &str) -> Config {
    if let Some(endpoint) = configured(endpoint) {
        config.endpoint = endpoint;
    }
    config.api_key = configured(api_key);
    config
}

fn configured(name: &str) -> Option<String> {
    std::env::var(name)
        .ok()
        .filter(|value| !value.trim().is_empty())
}

fn validate_choice_limit(limit: usize) -> Result<(), DecisionError> {
    if (1..=255).contains(&limit) {
        Ok(())
    } else {
        Err(DecisionError::Configuration)
    }
}
