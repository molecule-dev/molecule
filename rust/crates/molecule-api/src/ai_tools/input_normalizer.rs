//! Tool-input normalization and guarded execution wrapper.

use std::{collections::HashSet, error::Error, fmt, sync::Arc};

use indexmap::IndexMap;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};
use tokio_util::sync::CancellationToken;

use super::{
    redact_secrets,
    types::{AiTool, BoxFuture, ToolExecuteFn},
};

/// A tool call error whose message is meant for the model verbatim without generic wrapping.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ToolInputError {
    message: String,
}

impl ToolInputError {
    pub fn new(message: impl Into<String>) -> Self {
        Self {
            message: message.into(),
        }
    }

    pub fn message(&self) -> &str {
        &self.message
    }
}

impl fmt::Display for ToolInputError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.message)
    }
}

impl Error for ToolInputError {}

/// Error returned by a guarded tool implementation.
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum ToolHandlerError {
    /// Model-facing refusal returned verbatim as `{ "error": message }`.
    Input(ToolInputError),
    /// Internal/runtime error redacted and wrapped with parameter guidance.
    Runtime(String),
}

impl ToolHandlerError {
    pub fn input(message: impl Into<String>) -> Self {
        Self::Input(ToolInputError::new(message))
    }

    pub fn runtime(message: impl Into<String>) -> Self {
        Self::Runtime(message.into())
    }
}

impl From<ToolInputError> for ToolHandlerError {
    fn from(value: ToolInputError) -> Self {
        Self::Input(value)
    }
}

impl From<String> for ToolHandlerError {
    fn from(value: String) -> Self {
        Self::Runtime(value)
    }
}

impl fmt::Display for ToolHandlerError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Input(err) => err.fmt(f),
            Self::Runtime(msg) => f.write_str(msg),
        }
    }
}

impl Error for ToolHandlerError {}

/// One property entry inside a [`NormalizableSchema`].
#[derive(Clone, Debug, Default, Deserialize, PartialEq, Serialize)]
pub struct NormalizableSchemaProperty {
    #[serde(rename = "type", default, skip_serializing_if = "Option::is_none")]
    pub prop_type: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
}

/// Parameters object inside a [`NormalizableSchema`].
#[derive(Clone, Debug, Default, Deserialize, PartialEq, Serialize)]
pub struct NormalizableSchemaParameters {
    #[serde(rename = "type", default, skip_serializing_if = "Option::is_none")]
    pub schema_type: Option<String>,
    #[serde(default)]
    pub properties: IndexMap<String, NormalizableSchemaProperty>,
    #[serde(default)]
    pub required: Vec<String>,
}

/// JSON-Schema-ish shape declared by every tool in this package.
#[derive(Clone, Debug, Default, Deserialize, PartialEq, Serialize)]
pub struct NormalizableSchema {
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parameters: Option<NormalizableSchemaParameters>,
}

impl NormalizableSchema {
    /// Parse a normalizable schema from a tool's name and JSON Schema `Value`.
    pub fn from_json(name: impl Into<String>, parameters: &Value) -> Self {
        let parsed = parameters.as_object().map(|obj| {
            let schema_type = obj
                .get("type")
                .and_then(Value::as_str)
                .map(ToOwned::to_owned);
            let mut properties = IndexMap::new();
            if let Some(props) = obj.get("properties").and_then(Value::as_object) {
                for (key, val) in props {
                    let prop_type = val
                        .get("type")
                        .and_then(Value::as_str)
                        .map(ToOwned::to_owned);
                    let description = val
                        .get("description")
                        .and_then(Value::as_str)
                        .map(ToOwned::to_owned);
                    properties.insert(
                        key.clone(),
                        NormalizableSchemaProperty {
                            prop_type,
                            description,
                        },
                    );
                }
            }
            let required = obj
                .get("required")
                .and_then(Value::as_array)
                .map(|arr| {
                    arr.iter()
                        .filter_map(Value::as_str)
                        .map(ToOwned::to_owned)
                        .collect()
                })
                .unwrap_or_default();
            NormalizableSchemaParameters {
                schema_type,
                properties,
                required,
            }
        });
        Self {
            name: name.into(),
            parameters: parsed,
        }
    }
}

/// Result of normalizing one tool call's input.
#[derive(Clone, Debug, PartialEq)]
pub struct NormalizedInput {
    pub input: Map<String, Value>,
    pub missing: Vec<String>,
    pub aliased: Vec<String>,
}

/// Redactor function applied to runtime error messages before returning to the model.
pub type ErrorRedactor = Arc<dyn Fn(&str) -> String + Send + Sync>;

/// Options shared by [`guard_tool_execute`] and [`guard_ai_tool`].
#[derive(Clone, Default)]
pub struct GuardOptions {
    /// Redactor applied to thrown/runtime error messages before returning to the model.
    pub redact_error: Option<ErrorRedactor>,
}

fn param_aliases(key: &str) -> &'static [&'static str] {
    match key {
        "command" => &[
            "cmd",
            "shell",
            "script",
            "bash",
            "commandLine",
            "command_line",
            "run",
        ],
        "path" => &[
            "file",
            "filePath",
            "file_path",
            "filename",
            "file_name",
            "filepath",
            "target",
        ],
        "content" => &[
            "contents",
            "body",
            "text",
            "data",
            "source",
            "markdown",
            "fileContent",
            "file_content",
        ],
        "pattern" => &[
            "query",
            "regex",
            "search",
            "searchPattern",
            "search_pattern",
            "text",
        ],
        "old_path" => &[
            "from",
            "src",
            "source",
            "sourcePath",
            "source_path",
            "oldPath",
            "old",
        ],
        "new_path" => &[
            "to",
            "dest",
            "destination",
            "destinationPath",
            "destination_path",
            "newPath",
            "new",
        ],
        "name" => &[
            "skill",
            "skillName",
            "skill_name",
            "title",
            "planName",
            "plan_name",
        ],
        "cwd" => &[
            "dir",
            "directory",
            "workdir",
            "workingDirectory",
            "working_directory",
        ],
        "include" => &["glob", "filePattern", "file_pattern"],
        _ => &[],
    }
}

fn to_camel_case(key: &str) -> String {
    let mut out = String::with_capacity(key.len());
    let mut chars = key.chars().peekable();
    while let Some(ch) = chars.next() {
        if ch == '_'
            && let Some(&next) = chars.peek()
            && next.is_ascii_lowercase()
        {
            chars.next();
            out.push(next.to_ascii_uppercase());
            continue;
        }
        out.push(ch);
    }
    out
}

fn to_snake_case(key: &str) -> String {
    let mut out = String::with_capacity(key.len() + 4);
    let mut prev_alnum_lower_or_digit = false;
    for ch in key.chars() {
        if prev_alnum_lower_or_digit && ch.is_ascii_uppercase() {
            out.push('_');
            out.push(ch.to_ascii_lowercase());
            prev_alnum_lower_or_digit = false;
        } else {
            out.push(ch.to_ascii_lowercase());
            prev_alnum_lower_or_digit = ch.is_ascii_lowercase() || ch.is_ascii_digit();
        }
    }
    out
}

fn case_variants(key: &str) -> Vec<String> {
    let camel = to_camel_case(key);
    let snake = to_snake_case(key);
    let mut out = Vec::new();
    if camel != key {
        out.push(camel);
    }
    if snake != key && !out.contains(&snake) {
        out.push(snake);
    }
    out
}

fn is_present(map: &Map<String, Value>, key: &str) -> bool {
    matches!(map.get(key), Some(v) if !v.is_null())
}

/// Move known aliases onto declared parameter names and report missing required parameters.
pub fn normalize_tool_input(schema: &NormalizableSchema, raw: &Value) -> NormalizedInput {
    let mut input = raw.as_object().cloned().unwrap_or_default();
    let empty_props = IndexMap::new();
    let properties = schema
        .parameters
        .as_ref()
        .map_or(&empty_props, |p| &p.properties);
    let declared: Vec<String> = properties.keys().cloned().collect();
    let declared_set: HashSet<&str> = declared.iter().map(String::as_str).collect();
    let mut aliased = Vec::new();

    for key in &declared {
        if is_present(&input, key) {
            continue;
        }
        let mut candidates = case_variants(key);
        for &alias in param_aliases(key) {
            if !candidates.iter().any(|c| c == alias) {
                candidates.push(alias.to_owned());
            }
        }
        for alias in candidates {
            if declared_set.contains(alias.as_str()) {
                continue;
            }
            if !is_present(&input, &alias) {
                continue;
            }
            if let Some(val) = input.get(&alias).cloned() {
                input.insert(key.clone(), val);
                aliased.push(format!("{alias}→{key}"));
                break;
            }
        }
    }

    for key in &declared {
        if properties.get(key).and_then(|p| p.prop_type.as_deref()) != Some("string") {
            continue;
        }
        if let Some(val) = input.get(key) {
            match val {
                Value::Number(n) => {
                    input.insert(key.clone(), Value::String(n.to_string()));
                }
                Value::Bool(b) => {
                    input.insert(key.clone(), Value::String(b.to_string()));
                }
                _ => {}
            }
        }
    }

    let required = schema
        .parameters
        .as_ref()
        .map(|p| p.required.as_slice())
        .unwrap_or(&[]);
    let mut missing = Vec::new();
    for key in required {
        if !is_present(&input, key) {
            missing.push(key.clone());
            continue;
        }
        if let Some(Value::String(s)) = input.get(key)
            && s.trim().is_empty()
            && key != "content"
        {
            missing.push(key.clone());
        }
    }

    NormalizedInput {
        input,
        missing,
        aliased,
    }
}

/// Model-facing error message when required parameters remain missing after aliasing.
pub fn missing_param_error(
    schema: &NormalizableSchema,
    input: &Map<String, Value>,
    missing: &[String],
) -> String {
    let empty_props = IndexMap::new();
    let properties = schema
        .parameters
        .as_ref()
        .map_or(&empty_props, |p| &p.properties);
    let sent: Vec<&str> = input.keys().map(String::as_str).collect();
    let names = missing
        .iter()
        .map(|k| format!("\"{k}\""))
        .collect::<Vec<_>>()
        .join(", ");
    let mut example = Map::new();
    if let Some(params) = &schema.parameters {
        for key in &params.required {
            let ty = properties
                .get(key)
                .and_then(|p| p.prop_type.as_deref())
                .unwrap_or("value");
            example.insert(key.clone(), Value::String(format!("<{ty}>")));
        }
    }
    let example_json =
        serde_json::to_string(&Value::Object(example)).unwrap_or_else(|_| "{}".to_owned());
    let param_word = if missing.len() == 1 {
        "the parameter"
    } else {
        "the parameters"
    };
    let sent_part = if sent.is_empty() {
        "You sent no parameters. ".to_owned()
    } else {
        format!("You sent: {}. ", sent.join(", "))
    };
    format!(
        "{} needs {} {}. {}Call it as {}. This is a parameter-name problem, not a broken tool — retry the same call with the names above.",
        schema.name, param_word, names, sent_part, example_json
    )
}

/// Guarded handler function type taking normalized `Map<String, Value>` and cancellation token.
pub type GuardedToolImpl = Arc<
    dyn Fn(
            Map<String, Value>,
            CancellationToken,
        ) -> BoxFuture<'static, Result<Value, ToolHandlerError>>
        + Send
        + Sync,
>;

/// Wrap a tool handler so every call is normalized first and failures return actionable JSON errors.
pub fn guard_tool_execute(
    schema: NormalizableSchema,
    handler: GuardedToolImpl,
    options: GuardOptions,
) -> ToolExecuteFn {
    let redact = options
        .redact_error
        .unwrap_or_else(|| Arc::new(redact_secrets));
    Arc::new(move |raw: Value, cancel: CancellationToken| {
        let schema = schema.clone();
        let handler = Arc::clone(&handler);
        let redact = Arc::clone(&redact);
        Box::pin(async move {
            let normalized = normalize_tool_input(&schema, &raw);
            let input_keys: Vec<String> = normalized.input.keys().cloned().collect();
            match handler(normalized.input.clone(), cancel).await {
                Ok(value) => Ok(value),
                Err(ToolHandlerError::Input(err)) => Ok(json!({ "error": err.message() })),
                Err(ToolHandlerError::Runtime(msg)) => {
                    if !normalized.missing.is_empty() {
                        return Ok(json!({
                            "error": missing_param_error(&schema, &normalized.input, &normalized.missing)
                        }));
                    }
                    let message = redact(&msg);
                    let sent = if input_keys.is_empty() {
                        "(none)".to_owned()
                    } else {
                        input_keys.join(", ")
                    };
                    let required = schema
                        .parameters
                        .as_ref()
                        .map(|p| p.required.as_slice())
                        .unwrap_or(&[]);
                    let required_json =
                        serde_json::to_string(required).unwrap_or_else(|_| "[]".to_owned());
                    Ok(json!({
                        "error": format!(
                            "{} failed: {}. Parameters sent: {}. This tool expects {} — check them and retry.",
                            schema.name, message, sent, required_json
                        )
                    }))
                }
            }
        })
    })
}

/// Wrap an existing [`AiTool`] so its `execute` normalizes inputs and catches runtime errors.
pub fn guard_ai_tool(tool: AiTool, options: GuardOptions) -> AiTool {
    let schema = NormalizableSchema::from_json(&tool.name, &tool.parameters);
    let inner = Arc::clone(&tool.execute);
    let guarded = guard_tool_execute(
        schema,
        Arc::new(
            move |input: Map<String, Value>, cancel: CancellationToken| {
                let inner = Arc::clone(&inner);
                Box::pin(async move {
                    inner(Value::Object(input), cancel)
                        .await
                        .map_err(ToolHandlerError::Runtime)
                })
            },
        ),
        options,
    );
    AiTool {
        name: tool.name,
        description: tool.description,
        parameters: tool.parameters,
        execute: guarded,
        dynamic_description: tool.dynamic_description,
    }
}
