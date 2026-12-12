//! Execute typed application workflows with bounded conditions and approved HTTP targets.

mod evaluator;
mod network;

pub use evaluator::{evaluate, evaluate as safe_evaluate_condition};
pub use network::HttpTarget;

use std::{
    collections::BTreeMap,
    fmt,
    future::Future,
    sync::{Arc, LazyLock},
    time::Duration,
};

use futures_util::{StreamExt, future::BoxFuture};
use molecule_api::{
    ai::{Chat, Content, Event, Message, Role, provider},
    bond::Registry,
};
use regex_lite::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

use evaluator::{member, permitted_key, stringify};

const MAX_STEPS: usize = 128;
const MAX_DELAY_MS: u64 = 300_000;
pub(crate) const MAX_VALUE_BYTES: usize = 2 * 1024 * 1024;
static TEMPLATES: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"\$\{\$\.([^}]+)\}").expect("static workflow template"));

pub type Context = Map<String, Value>;
pub type Handler = Arc<dyn Fn(Context) -> BoxFuture<'static, Result<Value, Error>> + Send + Sync>;
pub type ConditionEvaluator = Arc<dyn Fn(&str, &Context) -> bool + Send + Sync>;

pub fn handler<F, FutureResult>(callback: F) -> Handler
where
    F: Fn(Context) -> FutureResult + Send + Sync + 'static,
    FutureResult: Future<Output = Result<Value, Error>> + Send + 'static,
{
    Arc::new(move |context| Box::pin(callback(context)))
}

#[derive(Default)]
pub struct Options {
    pub triggers: BTreeMap<String, Handler>,
    pub actions: BTreeMap<String, Handler>,
    pub condition: Option<ConditionEvaluator>,
    pub http_targets: Vec<HttpTarget>,
}

pub struct Engine {
    registry: Arc<Registry>,
    options: Options,
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Definition {
    pub trigger: String,
    #[serde(default)]
    pub trigger_input: Context,
    pub steps: Vec<Step>,
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum Step {
    Condition {
        expression: String,
    },
    Action {
        action: String,
        #[serde(default)]
        params: Context,
        output: Option<String>,
    },
    Delay {
        ms: u64,
    },
    Http {
        url: String,
        #[serde(default)]
        method: network::Method,
        #[serde(default)]
        headers: BTreeMap<String, String>,
        #[serde(default)]
        params: Context,
        body: Option<Value>,
        output: Option<String>,
    },
    AiPrompt {
        prompt: String,
        output: String,
    },
}

impl Step {
    fn kind(&self) -> Kind {
        match self {
            Self::Condition { .. } => Kind::Condition,
            Self::Action { .. } => Kind::Action,
            Self::Delay { .. } => Kind::Delay,
            Self::Http { .. } => Kind::Http,
            Self::AiPrompt { .. } => Kind::AiPrompt,
        }
    }
}

pub use network::Method;

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Kind {
    Condition,
    Action,
    Delay,
    Http,
    AiPrompt,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Outcome {
    Executed,
    Skipped,
    Errored,
}

#[derive(Debug, Serialize)]
pub struct Trace {
    pub index: i32,
    #[serde(rename = "type")]
    pub kind: Kind,
    pub outcome: Outcome,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Debug, Serialize)]
pub struct Run {
    pub ok: bool,
    pub context: Context,
    pub trace: Vec<Trace>,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Error {
    UnknownTrigger,
    UnknownAction,
    ActionFailed,
    MissingProvider,
    MissingAiProvider,
    InvalidInput,
    SizeLimit,
    DestinationDenied,
    RequestFailed,
    RequestRejected(u16),
}

impl fmt::Display for Error {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str(match self {
            Self::UnknownTrigger => "Workflow trigger is not registered",
            Self::UnknownAction => "Workflow action is not registered",
            Self::ActionFailed => "Workflow action failed",
            Self::MissingProvider => "Workflow provider is not bonded",
            Self::MissingAiProvider => "No AI provider bonded — ai_prompt step requires one",
            Self::InvalidInput => "Workflow step has invalid input",
            Self::SizeLimit => "Workflow exceeded its execution or data limit",
            Self::DestinationDenied => "Workflow HTTP destination is outside its configured scope",
            Self::RequestFailed => "Workflow request could not complete",
            Self::RequestRejected(status) => {
                return write!(formatter, "Workflow HTTP request returned {status}");
            }
        })
    }
}

impl std::error::Error for Error {}

impl Engine {
    pub fn new(registry: Arc<Registry>, options: Options) -> Self {
        Self { registry, options }
    }

    pub async fn execute(&self, definition: Definition) -> Run {
        let Some(trigger) = self.options.triggers.get(&definition.trigger) else {
            return Run {
                ok: false,
                context: Context::new(),
                trace: vec![trace(-1, Kind::Condition, Err(Error::UnknownTrigger))],
            };
        };
        let mut context = definition.trigger_input;
        let mut history = Vec::new();
        if definition.steps.len() > MAX_STEPS || !value_in_bounds(&context) {
            return Run {
                ok: false,
                context,
                trace: vec![trace(-1, Kind::Condition, Err(Error::SizeLimit))],
            };
        }
        let trigger_result = trigger(context.clone())
            .await
            .and_then(|output| merge_trigger_result(&mut context, output));
        if let Err(error) = trigger_result {
            return Run {
                ok: false,
                context,
                trace: vec![trace(-1, Kind::Condition, Err(error))],
            };
        }
        for (index, step) in definition.steps.iter().enumerate() {
            let result = self.step(step, &mut context).await;
            let result = if result.is_ok() && !value_in_bounds(&context) {
                Err(Error::SizeLimit)
            } else {
                result
            };
            history.push(trace(index as i32, step.kind(), result));
            match result {
                Ok(Outcome::Executed) => {}
                Ok(_) | Err(_) => {
                    return Run {
                        ok: result.is_ok(),
                        context,
                        trace: history,
                    };
                }
            }
        }
        Run {
            ok: true,
            context,
            trace: history,
        }
    }

    async fn step(&self, step: &Step, context: &mut Context) -> Result<Outcome, Error> {
        match step {
            Step::Condition { expression } => {
                let matched = self.options.condition.as_ref().map_or_else(
                    || evaluate(expression, context),
                    |function| function(expression, context),
                );
                if !matched {
                    return Ok(Outcome::Skipped);
                }
            }
            Step::Action {
                action,
                params,
                output,
            } => {
                let callback = self
                    .options
                    .actions
                    .get(action)
                    .ok_or(Error::UnknownAction)?;
                let output = output.as_deref().filter(|output| !output.is_empty());
                check_path(output)?;
                let input = params
                    .iter()
                    .map(|(key, value)| (key.clone(), resolve_value(value, context)))
                    .collect();
                let result = callback(input).await?;
                write_context(context, output, result);
            }
            Step::Delay { ms } => {
                if *ms > MAX_DELAY_MS {
                    return Err(Error::SizeLimit);
                }
                tokio::time::sleep(Duration::from_millis(*ms)).await;
            }
            Step::Http {
                url,
                method,
                headers,
                params,
                body,
                output,
            } => {
                let output = output.as_deref().filter(|output| !output.is_empty());
                check_path(output)?;
                let endpoint = resolve(url, context);
                let headers = headers
                    .iter()
                    .map(|(key, value)| (key.clone(), resolve(value, context)))
                    .collect();
                let params = params
                    .iter()
                    .map(|(key, value)| (key.clone(), resolve_value(value, context)))
                    .collect();
                let body = body.as_ref().map(|value| resolve_value(value, context));
                let answer = network::request(
                    &self.registry,
                    &self.options.http_targets,
                    &endpoint,
                    *method,
                    headers,
                    params,
                    body,
                )
                .await?;
                write_context(context, output, answer);
            }
            Step::AiPrompt { prompt, output } => {
                check_path(Some(output))?;
                let answer = self.prompt(resolve(prompt, context)).await?;
                write_context(context, Some(output), Value::String(answer));
            }
        }
        Ok(Outcome::Executed)
    }

    async fn prompt(&self, prompt: String) -> Result<String, Error> {
        if prompt.len() > MAX_VALUE_BYTES {
            return Err(Error::SizeLimit);
        }
        let ai = provider(&self.registry, None).ok_or(Error::MissingAiProvider)?;
        let mut response = ai.chat(Chat {
            messages: vec![Message {
                role: Role::User,
                content: Content::Text(prompt),
                reasoning: None,
            }],
            ..Chat::default()
        });
        let mut answer = String::new();
        while let Some(event) = response.next().await {
            match event {
                Ok(Event::Text { content }) => {
                    if answer.len().saturating_add(content.len()) > MAX_VALUE_BYTES {
                        return Err(Error::SizeLimit);
                    }
                    answer.push_str(&content);
                }
                Err(_) => return Err(Error::RequestFailed),
                _ => {}
            }
        }
        Ok(answer)
    }
}

fn trace(index: i32, kind: Kind, result: Result<Outcome, Error>) -> Trace {
    Trace {
        index,
        kind,
        outcome: result.unwrap_or(Outcome::Errored),
        error: result.err().map(|error| error.to_string()),
    }
}

fn value_in_bounds(value: &impl Serialize) -> bool {
    serde_json::to_vec(value).is_ok_and(|body| body.len() <= MAX_VALUE_BYTES)
}

fn merge_trigger_result(context: &mut Context, output: Value) -> Result<(), Error> {
    if !value_in_bounds(&output) {
        return Err(Error::SizeLimit);
    }
    match output {
        Value::Object(values) => {
            context.extend(values.into_iter().filter(|(key, _)| permitted_key(key)))
        }
        Value::Array(values) => context.extend(
            values
                .into_iter()
                .enumerate()
                .map(|(index, value)| (index.to_string(), value)),
        ),
        Value::String(value) => {
            context.extend(value.encode_utf16().enumerate().map(|(index, unit)| {
                let character =
                    char::from_u32(u32::from(unit)).unwrap_or(char::REPLACEMENT_CHARACTER);
                (index.to_string(), Value::String(character.to_string()))
            }))
        }
        _ => {}
    }
    if value_in_bounds(context) {
        Ok(())
    } else {
        Err(Error::SizeLimit)
    }
}

fn resolve(template: &str, context: &Context) -> String {
    TEMPLATES
        .replace_all(template, |matched: &regex_lite::Captures<'_>| {
            let mut fields = matched[1].split('.');
            let root = fields
                .next()
                .filter(|key| permitted_key(key))
                .and_then(|name| context.get(name))
                .cloned();
            let result = fields.fold(root, |value, key| {
                value.as_ref().and_then(|value| member(value, key))
            });
            result
                .filter(|value| !value.is_null())
                .map_or_else(String::new, |value| stringify(&value))
        })
        .into_owned()
}

fn resolve_value(value: &Value, context: &Context) -> Value {
    match value {
        Value::String(text) => Value::String(resolve(text, context)),
        Value::Array(values) => Value::Array(
            values
                .iter()
                .map(|value| resolve_value(value, context))
                .collect(),
        ),
        Value::Object(values) => Value::Object(
            values
                .iter()
                .filter(|(key, _)| permitted_key(key))
                .map(|(key, value)| (key.clone(), resolve_value(value, context)))
                .collect(),
        ),
        _ => value.clone(),
    }
}

fn check_path(path: Option<&str>) -> Result<(), Error> {
    if path.is_some_and(|path| {
        !path.split('.').all(permitted_key) || path.split('.').count() > 64 || path.len() > 4096
    }) {
        Err(Error::InvalidInput)
    } else {
        Ok(())
    }
}

fn write_context(context: &mut Context, path: Option<&str>, value: Value) {
    let Some(path) = path else {
        return;
    };
    let mut fields = path.split('.').peekable();
    let mut current = context;
    while let Some(field) = fields.next() {
        if fields.peek().is_none() {
            current.insert(field.into(), value);
            return;
        }
        let entry = current
            .entry(field.to_owned())
            .or_insert_with(|| Value::Object(Context::new()));
        if !entry.is_object() {
            *entry = Value::Object(Context::new());
        }
        current = entry
            .as_object_mut()
            .expect("workflow path contains an object");
    }
}
