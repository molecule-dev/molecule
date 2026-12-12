use std::collections::BTreeMap;

use molecule_api::ai::{Block, Chat, Content, Role, ToolChoice};
use serde_json::{Value, json};

const FOREIGN_SIGNATURE: &str = "skip_thought_signature_validator";

pub(crate) fn build(params: &mut Chat, model: &str) -> Value {
    let mut body = std::mem::take(&mut params.extra_body);
    let mut names = BTreeMap::new();
    let mut system = Vec::new();
    if let Some(text) = params.system.as_deref().filter(|text| !text.is_empty()) {
        system.push(text);
    }
    for message in &params.messages {
        match (&message.role, &message.content) {
            (Role::System, Content::Text(text)) => system.push(text.as_str()),
            (Role::System, Content::Blocks(blocks)) => {
                system.extend(blocks.iter().filter_map(|block| match block {
                    Block::Text { text } => Some(text.as_str()),
                    _ => None,
                }));
            }
            (_, Content::Blocks(blocks)) => {
                for block in blocks {
                    if let Block::ToolUse { id, name, .. } = block {
                        names.insert(id.as_str(), name.as_str());
                    }
                }
            }
            _ => {}
        }
    }
    let contents = params
        .messages
        .iter()
        .filter(|message| !matches!(message.role, Role::System))
        .map(|message| {
            let role = if matches!(message.role, Role::Assistant) {
                "model"
            } else {
                "user"
            };
            let parts = match &message.content {
                Content::Text(text) => vec![json!({"text":text})],
                Content::Blocks(blocks) => blocks.iter().map(|block| part(block, &names)).collect(),
            };
            json!({"role":role,"parts":parts})
        })
        .collect::<Vec<_>>();
    body.insert("contents".to_owned(), contents.into());
    // The Gemini API has no supported end-user attribution field.
    body.remove("user");
    if !system.is_empty() {
        body.insert(
            "systemInstruction".to_owned(),
            json!({"parts":[{"text":system.join("\n\n")}]}),
        );
    }
    let search = params
        .server_tools
        .iter()
        .any(|tool| tool.kind == "google_search");
    let has_functions = !params.tools.is_empty();
    let mut tools = Vec::new();
    if has_functions {
        let functions = params
            .tools
            .iter()
            .map(|tool| {
                json!({
                    "name":tool.name,"description":tool.description,"parameters":tool.input_schema
                })
            })
            .collect::<Vec<_>>();
        tools.push(json!({"functionDeclarations":functions}));
        let config = match &params.tool_choice {
            ToolChoice::Auto => json!({"mode":"AUTO"}),
            ToolChoice::Required => json!({"mode":"ANY"}),
            ToolChoice::Named(name) => json!({"mode":"ANY","allowedFunctionNames":[name]}),
        };
        let mut config = json!({"functionCallingConfig":config});
        if search {
            config["includeServerSideToolInvocations"] = true.into();
        }
        body.insert("toolConfig".to_owned(), config);
    }
    if search {
        tools.push(json!({"google_search":{}}));
    }
    if !tools.is_empty() {
        body.insert("tools".to_owned(), tools.into());
    }
    let mut generation = body
        .remove("generationConfig")
        .and_then(|value| value.as_object().cloned())
        .unwrap_or_default();
    if let Some(temperature) = params.temperature {
        generation.insert("temperature".to_owned(), json!(temperature));
    }
    if let Some(tokens) = params.max_tokens {
        generation.insert("maxOutputTokens".to_owned(), tokens.into());
    }
    if let Some(thinking) = params
        .thinking
        .as_ref()
        .filter(|_| supports_thinking(model))
    {
        let config =
            if let Some(effort) = thinking.effort.as_deref().filter(|value| !value.is_empty()) {
                json!({"includeThoughts":true,"thinkingLevel":effort})
            } else {
                json!({"includeThoughts":true,"thinkingBudget":thinking.budget_tokens})
            };
        generation.insert("thinkingConfig".to_owned(), config);
    }
    if !generation.is_empty() {
        body.insert("generationConfig".to_owned(), Value::Object(generation));
    }
    Value::Object(body)
}

fn supports_thinking(model: &str) -> bool {
    let model = model.to_ascii_lowercase();
    model.contains("gemini-2.5")
        || model.contains("thinking")
        || model.match_indices("gemini-").any(|(start, prefix)| {
            matches!(
                model.as_bytes().get(start + prefix.len()),
                Some(b'3'..=b'9')
            )
        })
}

fn part(block: &Block, names: &BTreeMap<&str, &str>) -> Value {
    match block {
        Block::Text { text } => json!({"text":text}),
        Block::Image { media_type, data }
        | Block::Document {
            media_type, data, ..
        }
        | Block::Audio { media_type, data }
        | Block::Video { media_type, data } => {
            json!({"inlineData":{"mimeType":media_type,"data":data}})
        }
        Block::ToolUse {
            name,
            input,
            signature,
            ..
        } => {
            let args = if input.is_null() {
                json!({})
            } else {
                input.clone()
            };
            let signature = signature
                .as_deref()
                .filter(|value| valid_signature(value))
                .unwrap_or(FOREIGN_SIGNATURE);
            json!({"functionCall":{"name":name,"args":args},"thoughtSignature":signature})
        }
        Block::ToolResult {
            tool_use_id,
            content,
        } => {
            let name = names
                .get(tool_use_id.as_str())
                .copied()
                .unwrap_or(tool_use_id);
            let response = if content.is_object() {
                content.clone()
            } else {
                json!({"result":content})
            };
            json!({"functionResponse":{"name":name,"response":response}})
        }
    }
}

fn valid_signature(value: &str) -> bool {
    let data = value.trim_end_matches('=');
    !data.is_empty()
        && value.len() - data.len() <= 2
        && data
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'+' | b'/' | b'_' | b'-'))
}
