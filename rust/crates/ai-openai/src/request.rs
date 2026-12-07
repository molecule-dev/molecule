use molecule_api::ai::{Block, Chat, Content, Role, ToolChoice};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use crate::Api;

const REPLAY_PREFIX: &str = "openai-responses-items:v1:";
const MAX_REPLAY_BYTES: usize = 1024 * 1024;

#[derive(Deserialize, Serialize)]
struct Replay {
    model: String,
    items: Vec<Value>,
}

pub(crate) fn replayable(item: &Value) -> bool {
    matches!(item["type"].as_str(), Some("reasoning" | "web_search_call"))
}

pub(crate) fn signature(model: &str, items: &mut Vec<Value>) -> Option<String> {
    if items.is_empty() {
        return None;
    }
    let payload = serde_json::to_string(&Replay {
        model: model.to_owned(),
        items: std::mem::take(items),
    })
    .ok()?;
    (payload.len() <= MAX_REPLAY_BYTES).then(|| format!("{REPLAY_PREFIX}{payload}"))
}

fn replayed(signature: Option<&str>, model: &str) -> Vec<Value> {
    let Some(payload) = signature.and_then(|signature| signature.strip_prefix(REPLAY_PREFIX))
    else {
        return Vec::new();
    };
    if payload.len() > MAX_REPLAY_BYTES {
        return Vec::new();
    }
    let Ok(payload) = serde_json::from_str::<Replay>(payload) else {
        return Vec::new();
    };
    payload
        .items
        .into_iter()
        .filter(|item| replayable(item) && (payload.model == model || item["type"] != "reasoning"))
        .collect()
}

pub(crate) fn body(params: &mut Chat, model: &str, max_tokens: u32, api: Api) -> Value {
    let mut body = std::mem::take(&mut params.extra_body);
    for managed in [
        "model",
        "input",
        "messages",
        "max_output_tokens",
        "max_completion_tokens",
        "max_tokens",
        "stream",
        "stream_options",
        "tools",
        "tool_choice",
        "store",
        "safety_identifier",
    ] {
        body.remove(managed);
    }
    body.insert("model".to_owned(), model.into());
    if let Some(user) = params
        .end_user_id
        .as_deref()
        .filter(|user| !user.is_empty())
    {
        body.insert("safety_identifier".to_owned(), user.into());
    }
    if let Some(temperature) = params.temperature {
        body.insert("temperature".to_owned(), json!(temperature));
    }
    let effort = params
        .thinking
        .as_ref()
        .and_then(|value| value.effort.as_deref())
        .filter(|value| !value.is_empty());
    let mut tools = Vec::new();
    match api {
        Api::Responses => {
            body.insert(
                "input".to_owned(),
                Value::Array(responses_input(params, model)),
            );
            body.insert("max_output_tokens".to_owned(), max_tokens.into());
            body.insert("store".to_owned(), false.into());
            body.insert("include".to_owned(), json!(["reasoning.encrypted_content"]));
            if let Some(effort) = effort {
                body.insert("reasoning".to_owned(), json!({"effort":effort}));
            }
            tools.extend(params.tools.iter().map(|tool| json!({"type":"function","name":tool.name,"description":tool.description,"parameters":tool.input_schema,"strict":false})));
            tools.extend(params.server_tools.iter().map(|tool| {
                let mut config = tool.options.clone();
                config.remove("name");
                config.insert("type".to_owned(), tool.kind.as_str().into());
                Value::Object(config)
            }));
        }
        Api::ChatCompletions => {
            body.insert("messages".to_owned(), Value::Array(chat_messages(params)));
            body.insert("max_completion_tokens".to_owned(), max_tokens.into());
            if let Some(effort) = effort {
                body.insert("reasoning_effort".to_owned(), effort.into());
            }
            if params.stream {
                body.insert("stream_options".to_owned(), json!({"include_usage":true}));
            }
            tools.extend(params.tools.iter().map(|tool| json!({"type":"function","function":{"name":tool.name,"description":tool.description,"parameters":tool.input_schema}})));
        }
    }
    if !tools.is_empty() {
        body.insert("tools".to_owned(), Value::Array(tools));
        let choice = match (&params.tool_choice, api) {
            (ToolChoice::Auto, _) => None,
            (ToolChoice::Required, _) => Some(json!("required")),
            (ToolChoice::Named(name), Api::Responses) => {
                Some(json!({"type":"function","name":name}))
            }
            (ToolChoice::Named(name), Api::ChatCompletions) => {
                Some(json!({"type":"function","function":{"name":name}}))
            }
        };
        if let Some(choice) = choice {
            body.insert("tool_choice".to_owned(), choice);
        }
    }
    if params.stream {
        body.insert("stream".to_owned(), true.into());
    }
    Value::Object(body)
}

fn responses_input(params: &Chat, model: &str) -> Vec<Value> {
    let mut items = Vec::new();
    if let Some(system) = params.system.as_deref().filter(|value| !value.is_empty()) {
        items.push(json!({"role":"developer","content":system}));
    }
    for message in &params.messages {
        let role = message.role;
        let Content::Blocks(blocks) = &message.content else {
            items.push(json!({"role":role,"content":message.content}));
            continue;
        };
        let mut parts = Vec::new();
        for block in blocks {
            match block {
                Block::ToolUse {
                    id,
                    name,
                    input,
                    signature,
                } => {
                    flush(role, &mut parts, &mut items);
                    items.extend(replayed(signature.as_deref(), model));
                    items.push(json!({"type":"function_call","call_id":id,"name":name,"arguments":arguments(input)}));
                }
                Block::ToolResult {
                    tool_use_id,
                    content,
                } => {
                    flush(role, &mut parts, &mut items);
                    items.push(json!({"type":"function_call_output","call_id":tool_use_id,"output":stringify(content)}));
                }
                _ => parts.push(part(block, role, Api::Responses)),
            }
        }
        flush(role, &mut parts, &mut items);
    }
    items
}

fn flush(role: Role, parts: &mut Vec<Value>, output: &mut Vec<Value>) {
    if !parts.is_empty() {
        output.push(json!({"role":role,"content":std::mem::take(parts)}));
    }
}

fn chat_messages(params: &Chat) -> Vec<Value> {
    let mut messages = Vec::new();
    if let Some(system) = params.system.as_deref().filter(|value| !value.is_empty()) {
        messages.push(json!({"role":"system","content":system}));
    }
    for message in &params.messages {
        let role = message.role;
        let Content::Blocks(blocks) = &message.content else {
            messages.push(json!({"role":role,"content":message.content}));
            continue;
        };
        if matches!(role, Role::System) {
            messages.push(json!({"role":"system","content":""}));
            continue;
        }
        let mut parts = Vec::new();
        let mut calls = Vec::new();
        let mut results = Vec::new();
        for block in blocks {
            match block {
                Block::ToolUse { id, name, input, .. } => calls.push(json!({"id":id,"type":"function","function":{"name":name,"arguments":arguments(input)}})),
                Block::ToolResult { tool_use_id, content } => results.push(json!({"role":"tool","tool_call_id":tool_use_id,"content":stringify(content)})),
                _ => parts.push(part(block, role, Api::ChatCompletions)),
            }
        }
        if !results.is_empty() {
            messages.extend(results);
            flush(role, &mut parts, &mut messages);
        } else if !calls.is_empty() {
            let content = if parts.is_empty() {
                Value::Null
            } else {
                Value::Array(parts)
            };
            messages.push(json!({"role":"assistant","content":content,"tool_calls":calls}));
        } else {
            let content = if parts.len() == 1 && parts[0]["type"] == "text" {
                parts.remove(0)["text"].clone()
            } else {
                Value::Array(parts)
            };
            messages.push(json!({"role":role,"content":content}));
        }
    }
    messages
}

fn part(block: &Block, role: Role, api: Api) -> Value {
    let text_type = match (api, role) {
        (Api::ChatCompletions, _) => "text",
        (Api::Responses, Role::Assistant) => "output_text",
        (Api::Responses, _) => "input_text",
    };
    let placeholder = |kind, media| json!({"type":text_type,"text":format!("[{kind} attachment ({media}) — not supported by this provider]")});
    match block {
        Block::Text { text } => json!({"type":text_type,"text":text}),
        Block::Image { media_type, data } => {
            let url = format!("data:{media_type};base64,{data}");
            match api {
                Api::Responses => json!({"type":"input_image","image_url":url}),
                Api::ChatCompletions => json!({"type":"image_url","image_url":{"url":url}}),
            }
        }
        Block::Document { media_type, .. } => placeholder("Document", media_type),
        Block::Audio { media_type, .. } => placeholder("Audio", media_type),
        Block::Video { media_type, .. } => placeholder("Video", media_type),
        Block::ToolUse { .. } | Block::ToolResult { .. } => json!({"type":text_type,"text":""}),
    }
}

fn arguments(input: &Value) -> String {
    if input.is_null() {
        "{}".to_owned()
    } else {
        input.to_string()
    }
}

fn stringify(value: &Value) -> String {
    value
        .as_str()
        .map_or_else(|| value.to_string(), str::to_owned)
}
