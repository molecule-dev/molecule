use std::{
    collections::{BTreeMap, BTreeSet},
    fmt,
    sync::LazyLock,
};

use molecule_api::middleware::validation::trim_coercion_whitespace;
use regex_lite::Regex;
use serde::{Deserialize, Deserializer, Serialize};
use serde_json::{Number, Value};
use uuid::Uuid;

const MAX_PAYLOAD_BYTES: usize = 2 * 1024 * 1024;
const MAX_DEPTH: usize = 128;
static PLACEHOLDER: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"\{\{([^{}]*)\}\}").expect("static resource template placeholder expression")
});

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(untagged)]
pub enum Scalar {
    Text(String),
    Number(Number),
    Boolean(bool),
    Null,
}

impl fmt::Display for Scalar {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Text(value) => formatter.write_str(value),
            Self::Number(value) => match value.as_f64() {
                Some(float) => formatter.write_str(ryu_js::Buffer::new().format(float)),
                None => write!(formatter, "{value}"),
            },
            Self::Boolean(value) => write!(formatter, "{value}"),
            Self::Null => Ok(()),
        }
    }
}

pub(crate) fn valid_variable(name: &str) -> bool {
    let mut bytes = name.bytes();
    bytes
        .next()
        .is_some_and(|byte| byte.is_ascii_alphabetic() || byte == b'_')
        && bytes.all(|byte| byte.is_ascii_alphanumeric() || byte == b'_')
}

pub type VariableValues = BTreeMap<String, Scalar>;

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TemplateVariable {
    pub name: String,
    #[serde(
        default,
        deserialize_with = "present",
        skip_serializing_if = "Option::is_none"
    )]
    pub default_value: Option<Scalar>,
    #[serde(
        default,
        deserialize_with = "present",
        skip_serializing_if = "Option::is_none"
    )]
    pub required: Option<bool>,
    #[serde(
        default,
        deserialize_with = "present",
        skip_serializing_if = "Option::is_none"
    )]
    pub description: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Template {
    pub id: Uuid,
    pub resource_type: String,
    pub slug: String,
    pub name: String,
    pub description: Option<String>,
    pub snapshot: Value,
    pub variables: Vec<TemplateVariable>,
    pub tags: Vec<String>,
    pub version: u32,
    pub is_public: bool,
    pub created_by: Option<Uuid>,
    pub created_at: String,
    pub updated_at: String,
}

impl Template {
    pub fn can_view(&self, viewer: Option<Uuid>) -> bool {
        self.is_public || self.can_edit(viewer)
    }

    pub fn can_edit(&self, viewer: Option<Uuid>) -> bool {
        viewer.is_some() && self.created_by == viewer
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Create {
    pub resource_type: String,
    pub slug: String,
    pub name: String,
    pub description: Option<String>,
    pub snapshot: Value,
    #[serde(default)]
    pub variables: Vec<TemplateVariable>,
    #[serde(default)]
    pub tags: Vec<String>,
    #[serde(default)]
    pub is_public: bool,
}

#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Update {
    #[serde(default, deserialize_with = "present")]
    pub name: Option<String>,
    #[serde(default, deserialize_with = "present")]
    pub description: Option<Option<String>>,
    #[serde(default, deserialize_with = "present")]
    pub snapshot: Option<Value>,
    #[serde(default, deserialize_with = "present")]
    pub variables: Option<Vec<TemplateVariable>>,
    #[serde(default, deserialize_with = "present")]
    pub tags: Option<Vec<String>>,
    #[serde(default, deserialize_with = "present")]
    pub is_public: Option<bool>,
}

impl Update {
    pub(crate) fn is_empty(&self) -> bool {
        self.name.is_none()
            && self.description.is_none()
            && self.snapshot.is_none()
            && self.variables.is_none()
            && self.tags.is_none()
            && self.is_public.is_none()
    }
}

fn present<'de, D, T>(decoder: D) -> Result<Option<T>, D::Error>
where
    D: Deserializer<'de>,
    T: Deserialize<'de>,
{
    T::deserialize(decoder).map(Some)
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InstantiateResult {
    pub payload: Value,
    pub resolved_variables: VariableValues,
    pub missing_variables: Vec<String>,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct ExpansionLimit;

impl fmt::Display for ExpansionLimit {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str("template instantiation exceeds the allowed size or nesting depth")
    }
}

impl std::error::Error for ExpansionLimit {}

pub fn merge_variable_values(
    declared: &[TemplateVariable],
    supplied: VariableValues,
) -> VariableValues {
    let mut merged: VariableValues = declared
        .iter()
        .filter_map(|decl| {
            decl.default_value
                .clone()
                .map(|value| (decl.name.clone(), value))
        })
        .collect();
    merged.extend(supplied);
    merged
}

pub fn instantiate_template(
    template: &Template,
    supplied: VariableValues,
) -> Result<InstantiateResult, ExpansionLimit> {
    let resolved_variables = merge_variable_values(&template.variables, supplied);
    let (payload, mut missing_variables) = substitute(&template.snapshot, &resolved_variables)?;
    let mut seen: BTreeSet<_> = missing_variables.iter().cloned().collect();
    for declaration in &template.variables {
        if declaration.required == Some(true)
            && matches!(
                resolved_variables.get(&declaration.name),
                None | Some(Scalar::Null)
            )
            && seen.insert(declaration.name.clone())
        {
            missing_variables.push(declaration.name.clone());
        }
    }
    Ok(InstantiateResult {
        payload,
        resolved_variables,
        missing_variables,
    })
}

pub fn substitute_string(
    input: &str,
    variables: &VariableValues,
) -> Result<(String, Vec<String>), ExpansionLimit> {
    let mut expansion = Expansion::new(variables);
    let output = expansion.string(input)?;
    Ok((output, expansion.missing))
}

pub fn substitute(
    value: &Value,
    variables: &VariableValues,
) -> Result<(Value, Vec<String>), ExpansionLimit> {
    let mut expansion = Expansion::new(variables);
    let output = expansion.value(value, 0)?;
    Ok((output, expansion.missing))
}

struct Expansion<'a> {
    variables: &'a VariableValues,
    budget: usize,
    missing: Vec<String>,
    seen: BTreeSet<String>,
}

impl<'a> Expansion<'a> {
    fn new(variables: &'a VariableValues) -> Self {
        Self {
            variables,
            budget: MAX_PAYLOAD_BYTES,
            missing: Vec::new(),
            seen: BTreeSet::new(),
        }
    }

    fn spend(&mut self, size: usize) -> Result<(), ExpansionLimit> {
        self.budget = self.budget.checked_sub(size).ok_or(ExpansionLimit)?;
        Ok(())
    }

    fn push(&mut self, destination: &mut String, text: &str) -> Result<(), ExpansionLimit> {
        self.spend(text.len())?;
        destination.push_str(text);
        Ok(())
    }

    fn string(&mut self, input: &str) -> Result<String, ExpansionLimit> {
        let mut output = String::new();
        let mut consumed = 0;
        for captures in PLACEHOLDER.captures_iter(input) {
            let placeholder = captures.get(0).expect("placeholder match");
            let name = trim_coercion_whitespace(&captures[1]);
            if !valid_variable(name) {
                continue;
            }
            self.push(&mut output, &input[consumed..placeholder.start()])?;
            match self.variables.get(name) {
                Some(Scalar::Text(text)) => self.push(&mut output, text)?,
                Some(value) => self.push(&mut output, &value.to_string())?,
                None => {
                    if self.seen.insert(name.to_owned()) {
                        self.missing.push(name.to_owned());
                    }
                    self.push(&mut output, placeholder.as_str())?;
                }
            }
            consumed = placeholder.end();
        }
        self.push(&mut output, &input[consumed..])?;
        Ok(output)
    }

    fn value(&mut self, input: &Value, depth: usize) -> Result<Value, ExpansionLimit> {
        if depth > MAX_DEPTH {
            return Err(ExpansionLimit);
        }
        self.spend(1)?;
        match input {
            Value::String(text) => self.string(text).map(Value::String),
            Value::Array(values) => values
                .iter()
                .map(|value| self.value(value, depth + 1))
                .collect::<Result<_, _>>()
                .map(Value::Array),
            Value::Object(entries) => entries
                .iter()
                .map(|(key, value)| {
                    self.spend(key.len())?;
                    Ok((key.clone(), self.value(value, depth + 1)?))
                })
                .collect::<Result<_, _>>()
                .map(Value::Object),
            _ => Ok(input.clone()),
        }
    }
}
