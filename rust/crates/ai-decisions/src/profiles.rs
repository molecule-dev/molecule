use std::time::Duration;

use async_trait::async_trait;
use base64::{Engine, engine::general_purpose::STANDARD};
use http::HeaderMap;
use molecule_api::{
    ai_decisions::{DecisionError, DecisionsProvider, Image, Input, Outcome},
    secrets::{Definition, Definitions},
};
use serde::Serialize;

use crate::{Config, HeadersProvider, SystemOne, configured_env};

const MIB: usize = 1024 * 1024;
const SYSTEM_ONE: &[&str] = &["v1", "systemone"];

pub const DEFAULT_INTERN_DECISION_URL: &str = "http://127.0.0.1:7860";
pub const DEFAULT_JEFF_URL: &str = "http://localhost:8000";
pub const DEFAULT_JEFF_MODEL: &str = "jeff-latest";
pub const DEFAULT_JEFF_MAX_OPTIONS: usize = 26;
pub const DEFAULT_KEV_URL: &str = "http://localhost:8008";
pub const DEFAULT_KEV_MODEL: &str = "kev-latest";
pub const DEFAULT_KEV_MAX_OPTIONS: usize = 255;
pub const DEFAULT_KEV_TIMEOUT: Duration = Duration::from_secs(120);
pub const DEFAULT_LIQUID_D1_URL: &str = "https://api.liquid.ai";
pub const HOSTED_LIQUID_D1_PATH: &str = "/decisions/v1/systemone";
pub const SELF_HOSTED_D1_PATH: &str = "/v1/systemone";
pub const DEFAULT_LIQUID_D1_MODEL: &str = "d1";
pub const DEFAULT_LIQUID_D1_TIMEOUT: Duration = Duration::from_secs(30);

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

/// Configuration for [`LiquidD1`], which resolves unset fields from environment
/// variables (`LIQUID_DECISIONS_URL`, `LIQUID_BASE_URL`, `LIQUID_API_KEY`) on
/// every `decide()` call so secrets loaded asynchronously after construction
/// take effect immediately.
#[derive(Clone)]
pub struct LiquidD1Config {
    pub api_key: Option<String>,
    pub base_url: Option<String>,
    pub decisions_url: Option<String>,
    pub model: Option<String>,
    pub headers: HeaderMap,
    pub headers_provider: Option<HeadersProvider>,
    pub timeout: Duration,
    pub retries: u8,
}

impl Default for LiquidD1Config {
    fn default() -> Self {
        Self {
            api_key: None,
            base_url: None,
            decisions_url: None,
            model: None,
            headers: HeaderMap::new(),
            headers_provider: None,
            timeout: DEFAULT_LIQUID_D1_TIMEOUT,
            retries: 3,
        }
    }
}

/// Liquid d1 provider that resolves environment configuration on each `decide()` call.
pub struct LiquidD1 {
    config: LiquidD1Config,
}

impl LiquidD1 {
    pub fn new(config: LiquidD1Config) -> Self {
        Self { config }
    }

    pub fn from_env() -> Self {
        Self::new(LiquidD1Config::default())
    }

    pub fn register_secrets(definitions: &Definitions) {
        SystemOne::register_liquid_d1_secrets(definitions);
    }

    fn resolve(&self) -> Result<SystemOne, DecisionError> {
        let decisions_url = self
            .config
            .decisions_url
            .clone()
            .filter(|value| !value.trim().is_empty())
            .or_else(|| configured_env("LIQUID_DECISIONS_URL"));
        let target = if decisions_url.is_some() {
            LiquidTarget::SelfHosted
        } else {
            LiquidTarget::Hosted
        };
        let endpoint = match target {
            LiquidTarget::SelfHosted => decisions_url.expect("checked above"),
            LiquidTarget::Hosted => self
                .config
                .base_url
                .clone()
                .filter(|value| !value.trim().is_empty())
                .or_else(|| configured_env("LIQUID_BASE_URL"))
                .unwrap_or_else(|| DEFAULT_LIQUID_D1_URL.to_owned()),
        };
        let api_key = match &self.config.api_key {
            Some(key) => (!key.trim().is_empty()).then(|| key.clone()),
            None => configured_env("LIQUID_API_KEY"),
        };
        let model = self
            .config
            .model
            .clone()
            .filter(|value| !value.trim().is_empty())
            .or_else(|| Some(DEFAULT_LIQUID_D1_MODEL.to_owned()));
        SystemOne::liquid_d1(
            Config {
                endpoint,
                api_key,
                model,
                headers: self.config.headers.clone(),
                headers_provider: self.config.headers_provider.clone(),
                timeout: self.config.timeout,
                retries: self.config.retries,
            },
            target,
        )
    }
}

#[async_trait]
impl DecisionsProvider for LiquidD1 {
    fn name(&self) -> &str {
        "liquid-d1"
    }

    async fn decide(&self, input: Input) -> Result<Outcome, DecisionError> {
        self.resolve()?.decide(input).await
    }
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

    pub fn jev() -> Self {
        Self {
            max_request_bytes: 2 * MIB,
            limits: Limits {
                min_choices: 1,
                max_choices: 255,
                ..Limits::STANDARD
            },
            ..Self::standard("jev")
        }
    }

    pub fn laya() -> Self {
        Self {
            max_request_bytes: 2 * MIB,
            limits: Limits {
                min_choices: 1,
                max_choices: 100,
                min_scores: 2,
                max_scores: 32,
                ..Limits::STANDARD
            },
            ..Self::standard("laya")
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
            endpoint: DEFAULT_INTERN_DECISION_URL.into(),
            ..Self::laya()
        }
    }

    pub fn jeff() -> Self {
        Self {
            endpoint: DEFAULT_JEFF_URL.into(),
            model: Some(DEFAULT_JEFF_MODEL.into()),
            ..Self::laya()
        }
    }

    pub fn kev() -> Self {
        Self {
            endpoint: DEFAULT_KEV_URL.into(),
            model: Some(DEFAULT_KEV_MODEL.into()),
            timeout: DEFAULT_KEV_TIMEOUT,
            ..Self::laya()
        }
    }

    pub fn liquid_d1(target: LiquidTarget) -> Self {
        let endpoint = match target {
            LiquidTarget::Hosted => DEFAULT_LIQUID_D1_URL,
            LiquidTarget::SelfHosted => "http://localhost:8080",
        };
        Self {
            endpoint: endpoint.into(),
            model: Some(DEFAULT_LIQUID_D1_MODEL.into()),
            timeout: DEFAULT_LIQUID_D1_TIMEOUT,
            ..Self::laya()
        }
    }
}

impl SystemOne {
    pub fn register_intern_decision_secrets(definitions: &Definitions) {
        let mut url = Definition::required(
            "INTERN_DECISION_URL",
            "Intern-Decision server URL — The base URL of your Intern-Decision service (clone github.com/internlm/Intern-Decision, pip install -r requirements-inference.txt, set MODEL_CHECKPOINT, then bash scripts/demo.sh), or of an authenticating proxy in front of it. Defaults to http://127.0.0.1:7860.",
        );
        url.required = false;
        url.help_url = Some("https://github.com/internlm/Intern-Decision#readme".to_owned());
        url.example = Some(DEFAULT_INTERN_DECISION_URL.to_owned());
        definitions.register(url);

        let mut key = Definition::required(
            "INTERN_DECISION_API_KEY",
            "Intern-Decision proxy API key — The bearer token your authenticating proxy in front of the Intern-Decision service requires. The service itself has no authentication.",
        );
        key.required = false;
        key.help_url = Some("https://github.com/internlm/Intern-Decision#readme".to_owned());
        key.example = Some("a-long-random-string".to_owned());
        definitions.register(key);
    }

    pub fn register_jeff_secrets(definitions: &Definitions) {
        let mut url = Definition::required(
            "JEFF_URL",
            "Jeff server URL — The base URL of your jeff-serve host (clone github.com/firelex/jeff, uv sync, download a checkpoint, then JEFF_CHECKPOINT=<dir> uv run jeff-serve). Defaults to http://localhost:8000.",
        );
        url.required = false;
        url.help_url = Some("https://github.com/firelex/jeff#readme".to_owned());
        url.example = Some(DEFAULT_JEFF_URL.to_owned());
        definitions.register(url);

        let mut key = Definition::required(
            "JEFF_API_KEY",
            "Jeff server API key — The bearer token your jeff-serve host requires, if you set JEFF_API_KEY on the server.",
        );
        key.required = false;
        key.help_url = Some("https://github.com/firelex/jeff#readme".to_owned());
        key.example = Some("a-long-random-string".to_owned());
        definitions.register(key);
    }

    pub fn register_kev_secrets(definitions: &Definitions) {
        let mut url = Definition::required(
            "KEV_URL",
            "Kev server URL — The base URL of your kev.serve host (clone github.com/jaredpalmer/kev, uv sync --extra serve, then uv run --extra serve python -m kev.serve --run jaredpalmer/kev-4b@v1.0). Defaults to http://localhost:8008.",
        );
        url.required = false;
        url.help_url = Some("https://github.com/jaredpalmer/kev#readme".to_owned());
        url.example = Some(DEFAULT_KEV_URL.to_owned());
        definitions.register(url);

        let mut key = Definition::required(
            "KEV_API_KEY",
            "Kev server API key — The bearer token your kev.serve host requires, if you set KEV_API_KEY on the server.",
        );
        key.required = false;
        key.help_url = Some("https://github.com/jaredpalmer/kev#readme".to_owned());
        key.example = Some("a-long-random-string".to_owned());
        definitions.register(key);
    }

    pub fn register_liquid_d1_secrets(definitions: &Definitions) {
        let mut key = Definition::required(
            "LIQUID_API_KEY",
            "Liquid AI API key — Create a key at console.liquid.ai (Dashboard > API Keys; keys start with liquid_); it is sent as a bearer token to the Liquid d1 decisions API. Required for the hosted API; not needed when LIQUID_DECISIONS_URL points at your own llama-server.",
        );
        key.required = false;
        key.help_url = Some("https://console.liquid.ai".to_owned());
        key.example = Some("liquid_...".to_owned());
        definitions.register(key);

        let mut base = Definition::required(
            "LIQUID_BASE_URL",
            "Hosted Liquid API base URL — Override only to put a gateway in front of the hosted API (the route /decisions/v1/systemone is appended; LIQUID_DECISIONS_URL replaces the hosted API entirely). Defaults to https://api.liquid.ai.",
        );
        base.required = false;
        base.help_url = Some("https://docs.liquid.ai/lfm/models/d1".to_owned());
        base.example = Some("https://liquid-gateway.internal".to_owned());
        definitions.register(base);

        let mut local = Definition::required(
            "LIQUID_DECISIONS_URL",
            "Self-hosted d1 server URL — Base URL of a llama-server running the open d1 weights (llama-server -hf LiquidAI/d1-3B-GGUF:Q8_0 binds http://127.0.0.1:8080); the bond calls its /v1/systemone route with no API key. Leave unset to use the hosted Liquid API.",
        );
        local.required = false;
        local.help_url = Some("https://docs.liquid.ai/lfm/models/d1-3b".to_owned());
        local.example = Some("http://127.0.0.1:8080".to_owned());
        definitions.register(local);
    }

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
        let target = if configured_env("LIQUID_DECISIONS_URL").is_some() {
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

    pub fn jeff(mut config: Config, max_choices: Option<usize>) -> Result<Self, DecisionError> {
        let max_choices = max_choices.unwrap_or(DEFAULT_JEFF_MAX_OPTIONS);
        validate_choice_limit(max_choices)?;
        if config
            .model
            .as_deref()
            .is_none_or(|model| model.trim().is_empty())
        {
            config.model = Some(DEFAULT_JEFF_MODEL.into());
        }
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

    pub fn kev(mut config: Config, max_options: Option<usize>) -> Result<Self, DecisionError> {
        let max_options = max_options.unwrap_or(DEFAULT_KEV_MAX_OPTIONS);
        validate_choice_limit(max_options)?;
        if config
            .model
            .as_deref()
            .is_none_or(|model| model.trim().is_empty())
        {
            config.model = Some(DEFAULT_KEV_MODEL.into());
        }
        Self::new(
            Profile {
                max_request_bytes: 4 * MIB,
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

    pub fn liquid_d1(mut config: Config, target: LiquidTarget) -> Result<Self, DecisionError> {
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
        if config
            .model
            .as_deref()
            .is_none_or(|model| model.trim().is_empty())
        {
            config.model = Some(DEFAULT_LIQUID_D1_MODEL.into());
        }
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
    if let Some(endpoint) = configured_env(endpoint) {
        config.endpoint = endpoint;
    }
    config.api_key = configured_env(api_key);
    config
}

fn validate_choice_limit(limit: usize) -> Result<(), DecisionError> {
    if (1..=255).contains(&limit) {
        Ok(())
    } else {
        Err(DecisionError::Configuration)
    }
}
