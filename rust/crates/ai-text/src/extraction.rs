//! Extract and validate declared fields from document text.

use chrono::{DateTime, NaiveDate};
use molecule_api::{
    ai::{AI, Chat, Role},
    bond::Registry,
};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use std::collections::{BTreeMap, BTreeSet};
use tokio_util::sync::CancellationToken;

use crate::{TextError, complete, message, parse_object, resolve};

#[derive(Clone, Copy, Debug, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum FieldType {
    String,
    Number,
    Boolean,
    Date,
    Array,
    Object,
}

impl FieldType {
    fn name(self) -> &'static str {
        match self {
            Self::String => "string",
            Self::Number => "number",
            Self::Boolean => "boolean",
            Self::Date => "date",
            Self::Array => "array",
            Self::Object => "object",
        }
    }

    fn accepts(self, value: &Value) -> bool {
        match self {
            Self::String => value.is_string(),
            Self::Number => value.is_number(),
            Self::Boolean => value.is_boolean(),
            Self::Array => value.is_array(),
            Self::Object => value.is_object(),
            Self::Date => value.as_str().is_some_and(|value| {
                NaiveDate::parse_from_str(value, "%Y-%m-%d").is_ok()
                    || DateTime::parse_from_rfc3339(value).is_ok()
            }),
        }
    }
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct Field {
    pub name: String,
    pub description: String,
    #[serde(rename = "type")]
    pub field_type: FieldType,
    #[serde(default)]
    pub required: bool,
}

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(default, rename_all = "camelCase")]
pub struct ExtractOptions {
    pub text: String,
    pub fields: Vec<Field>,
    pub context: Option<String>,
    pub model: Option<String>,
    pub provider: Option<String>,
    pub temperature: Option<f64>,
    #[serde(skip)]
    pub cancellation: CancellationToken,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
pub struct Extraction {
    pub data: Map<String, Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub confidence: Option<BTreeMap<String, f64>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reasoning: Option<String>,
}

#[derive(Deserialize)]
struct ModelExtraction {
    data: Map<String, Value>,
    confidence: Option<BTreeMap<String, Value>>,
    reasoning: Option<String>,
}

pub async fn extract_fields(
    registry: &Registry,
    options: ExtractOptions,
) -> Result<Extraction, TextError> {
    let provider =
        resolve(registry, AI, options.provider.as_deref()).ok_or(TextError::MissingChatProvider)?;
    let names = options
        .fields
        .iter()
        .map(|field| field.name.as_str())
        .collect::<BTreeSet<_>>();
    if names.contains("")
        || names.len() != options.fields.len()
        || options
            .temperature
            .is_some_and(|temperature| !temperature.is_finite())
    {
        return Err(TextError::InvalidExtraction);
    }
    let full_prompt = prompt(&options);
    let (raw, _) = complete(
        provider.as_ref(),
        Chat {
            messages: vec![message(Role::User, full_prompt)],
            model: options.model,
            temperature: Some(options.temperature.unwrap_or(0.0)),
            cancellation: options.cancellation,
            ..Chat::default()
        },
    )
    .await?;
    let Some(mut parsed) = parse_object::<ModelExtraction>(&raw) else {
        return Ok(Extraction {
            data: Map::new(),
            confidence: None,
            reasoning: Some("AI returned malformed JSON".into()),
        });
    };
    let mut data = Map::new();
    let mut confidence = BTreeMap::new();
    for field in options.fields {
        let value = parsed
            .data
            .remove(&field.name)
            .filter(|value| field.field_type.accepts(value))
            .unwrap_or(Value::Null);
        if !value.is_null() {
            let score = parsed
                .confidence
                .as_ref()
                .and_then(|scores| scores.get(&field.name))
                .and_then(Value::as_f64)
                .filter(|score| (0.0..=1.0).contains(score));
            if let Some(score) = score {
                confidence.insert(field.name.clone(), score);
            }
        }
        data.insert(field.name, value);
    }
    Ok(Extraction {
        data,
        confidence: (!confidence.is_empty()).then_some(confidence),
        reasoning: parsed.reasoning,
    })
}

pub fn missing_required_fields<'a>(extraction: &Extraction, fields: &'a [Field]) -> Vec<&'a str> {
    fields
        .iter()
        .filter(|field| {
            field.required && extraction.data.get(&field.name).is_none_or(Value::is_null)
        })
        .map(|field| field.name.as_str())
        .collect()
}

fn prompt(options: &ExtractOptions) -> String {
    let context = options
        .context
        .as_deref()
        .filter(|value| !value.is_empty())
        .map_or_else(String::new, |value| {
            format!("Document context: {value}\n\n")
        });
    let fields = options
        .fields
        .iter()
        .map(|field| {
            let name = serde_json::to_string(&field.name).expect("field name always serializes");
            let required = if field.required { " (REQUIRED)" } else { "" };
            format!(
                "- {name} ({}){required}: {}",
                field.field_type.name(),
                field.description
            )
        })
        .collect::<Vec<_>>()
        .join("\n");
    let text = &options.text;
    format!(
        concat!(
            "You are extracting structured data from a document.\n\n",
            "{context}Extract the following fields. Return null for fields you cannot find.\n\n",
            "Fields to extract:\n{fields}\n\n",
            "Respond with ONLY a JSON object in this shape: ",
            "{{\"data\":{{\"<field_name>\":null}},\"confidence\":{{\"<field_name>\":0.0}},\"reasoning\":\"...\"}}. ",
            "Confidence values must be from 0 to 1. Dates use ISO 8601.\n\n",
            "Document text:\n{text}"
        ),
        context = context,
        fields = fields,
        text = text
    )
}
