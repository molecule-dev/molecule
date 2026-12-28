use molecule_api::ai::{Block, Chat, Content, Role, ToolChoice};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use crate::{Api, Vendor};

const MAX_REPLAY_BYTES: usize = 1024 * 1024;

fn replay_prefix(vendor: Vendor) -> &'static str {
    match vendor {
        Vendor::Alibaba => "alibaba-responses-items:v1:",
        Vendor::OpenAi | Vendor::DeepSeek | Vendor::Local | Vendor::MiniMax | Vendor::Zhipu => {
            "openai-responses-items:v1:"
        }
        Vendor::Xai => "xai-responses-items:v1:",
        Vendor::Moonshot => "moonshot-responses-items:v1:",
    }
}

#[derive(Deserialize, Serialize)]
struct Replay {
    model: String,
    items: Vec<Value>,
}

pub(crate) fn replayable(item: &Value) -> bool {
    matches!(item["type"].as_str(), Some("reasoning" | "web_search_call"))
}

pub(crate) fn signature(model: &str, items: &mut Vec<Value>, vendor: Vendor) -> Option<String> {
    if items.is_empty() {
        return None;
    }
    let payload = serde_json::to_string(&Replay {
        model: model.to_owned(),
        items: std::mem::take(items),
    })
    .ok()?;
    (payload.len() <= MAX_REPLAY_BYTES).then(|| format!("{}{payload}", replay_prefix(vendor)))
}

fn replayed(signature: Option<&str>, model: &str, vendor: Vendor) -> Vec<Value> {
    let Some(payload) =
        signature.and_then(|signature| signature.strip_prefix(replay_prefix(vendor)))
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

pub(crate) fn body(
    params: &mut Chat,
    model: &str,
    max_tokens: u32,
    api: Api,
    vendor: Vendor,
) -> Value {
    let mut body = if vendor == Vendor::Xai && api == Api::ChatCompletions {
        serde_json::Map::new()
    } else {
        std::mem::take(&mut params.extra_body)
    };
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
    if vendor != Vendor::OpenAi {
        body.remove("user");
    }
    body.insert("model".to_owned(), model.into());
    if let Some(user) = params
        .end_user_id
        .as_deref()
        .filter(|user| !user.is_empty())
    {
        let field = match vendor {
            Vendor::OpenAi => "safety_identifier",
            Vendor::Moonshot if api == Api::Responses => "safety_identifier",
            Vendor::Alibaba
            | Vendor::Xai
            | Vendor::DeepSeek
            | Vendor::Local
            | Vendor::MiniMax
            | Vendor::Moonshot
            | Vendor::Zhipu => "user",
        };
        body.insert(field.to_owned(), user.into());
    }
    if let Some(temperature) = params.temperature.filter(|_| {
        if matches!(vendor, Vendor::Moonshot | Vendor::MiniMax) && api == Api::Responses {
            return false;
        }
        !(matches!(vendor, Vendor::Xai | Vendor::DeepSeek | Vendor::Zhipu)
            && api == Api::ChatCompletions
            && params.thinking.is_some())
    }) {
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
                Value::Array(responses_input(params, model, vendor)),
            );
            body.insert("max_output_tokens".to_owned(), max_tokens.into());
            body.insert("store".to_owned(), false.into());
            if vendor == Vendor::OpenAi {
                body.insert("include".to_owned(), json!(["reasoning.encrypted_content"]));
            } else if let Some(system) =
                params.system.as_deref().filter(|system| !system.is_empty())
            {
                body.insert("instructions".to_owned(), system.into());
            }
            // Moonshot's effort is set after this body is built, from the CATALOG id
            // (moonshot::configure_responses): only the mapped one is known here.
            let effort = if vendor == Vendor::Moonshot {
                None
            } else {
                effort
            };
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
            body.insert(
                "messages".to_owned(),
                Value::Array(chat_messages(params, vendor)),
            );
            let token_field = if matches!(vendor, Vendor::DeepSeek | Vendor::Local) {
                "max_tokens"
            } else {
                "max_completion_tokens"
            };
            body.insert(token_field.to_owned(), max_tokens.into());
            let effort = effort.or_else(|| {
                params.thinking.as_ref().and_then(|value| match vendor {
                    Vendor::Alibaba
                    | Vendor::MiniMax
                    | Vendor::OpenAi
                    | Vendor::Local
                    | Vendor::Moonshot => None,
                    Vendor::Xai | Vendor::Zhipu => Some(if value.budget_tokens >= 8_000 {
                        "high"
                    } else {
                        "low"
                    }),
                    Vendor::DeepSeek => Some(if value.budget_tokens >= 12_000 {
                        "max"
                    } else {
                        "high"
                    }),
                })
            });
            if let Some(effort) = effort {
                body.insert("reasoning_effort".to_owned(), effort.into());
            }
            if params.stream {
                body.insert("stream_options".to_owned(), json!({"include_usage":true}));
            }
            tools.extend(params.tools.iter().map(|tool| json!({"type":"function","function":{"name":tool.name,"description":tool.description,"parameters":tool.input_schema}})));
            if vendor == Vendor::DeepSeek {
                let thinking = params.thinking.is_some();
                body.insert(
                    "thinking".to_owned(),
                    json!({"type":if thinking { "enabled" } else { "disabled" }}),
                );
                if thinking {
                    body.remove("temperature");
                }
                let stops = params
                    .stop
                    .iter()
                    .filter(|value| !value.is_empty())
                    .take(16)
                    .collect::<Vec<_>>();
                if !stops.is_empty() {
                    body.insert("stop".to_owned(), json!(stops));
                }
                tools.extend(params.server_tools.iter().filter_map(|tool| {
                    let search = matches!(tool.kind.as_str(), "web_search" | "deepseek_web_search");
                    if search && !params.tools.is_empty() && !thinking {
                        return None;
                    }
                    let mut config = tool.options.clone();
                    config.remove("name");
                    config.insert(
                        "type".to_owned(),
                        if search {
                            "deepseek_web_search".into()
                        } else {
                            tool.kind.as_str().into()
                        },
                    );
                    Some(Value::Object(config))
                }));
            }
            if vendor == Vendor::Local {
                let stops = params
                    .stop
                    .iter()
                    .filter(|value| !value.is_empty())
                    .take(4)
                    .collect::<Vec<_>>();
                if !stops.is_empty() {
                    body.insert("stop".to_owned(), json!(stops));
                }
            }
            if vendor == Vendor::Zhipu {
                tools.extend(params.server_tools.iter().map(|tool| {
                    let kind = tool.kind.as_str();
                    let mut config = tool.options.clone();
                    config.remove("name");
                    config.remove("type");
                    config.entry("enable").or_insert_with(|| true.into());
                    config.entry("search_result").or_insert_with(|| true.into());
                    json!({"type":kind, (kind): config})
                }));
            }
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
        if let Some(choice) = choice.filter(|_| {
            if vendor == Vendor::Moonshot && api == Api::Responses {
                return false;
            }
            vendor != Vendor::DeepSeek || !params.tools.is_empty() && params.thinking.is_none()
        }) {
            body.insert("tool_choice".to_owned(), choice);
        }
    }
    if params.stream
        || matches!(
            vendor,
            Vendor::Alibaba
                | Vendor::MiniMax
                | Vendor::Xai
                | Vendor::DeepSeek
                | Vendor::Moonshot
                | Vendor::Zhipu
        ) && api == Api::ChatCompletions
    {
        body.insert("stream".to_owned(), params.stream.into());
    }
    Value::Object(body)
}

fn responses_input(params: &Chat, model: &str, vendor: Vendor) -> Vec<Value> {
    let mut items = Vec::new();
    if let Some(system) = params
        .system
        .as_deref()
        .filter(|value| vendor == Vendor::OpenAi && !value.is_empty())
    {
        items.push(json!({"role":"developer","content":system}));
    }
    for message in &params.messages {
        let role = message.role;
        let Content::Blocks(blocks) = &message.content else {
            let Content::Text(text) = &message.content else {
                unreachable!("message content is text or blocks");
            };
            if vendor == Vendor::Moonshot {
                // Moonshot's server-side web_search runs only for a message item whose
                // content is input_text / output_text PARTS: probed live 2026-12-28, an
                // item with a bare content string never searched while the parts form
                // always did. Empty text is dropped: the endpoint refuses it with 400.
                if !text.is_empty() {
                    items.push(json!({"role":role,"content":[part(
                        &Block::Text { text: text.clone() }, role, Api::Responses
                    )]}));
                }
            } else {
                items.push(json!({"role":role,"content":message.content}));
            }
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
                    if vendor != Vendor::MiniMax {
                        items.extend(replayed(signature.as_deref(), model, vendor));
                    }
                    items.push(json!({"type":"function_call","call_id":id,"name":name,"arguments":arguments(input)}));
                }
                Block::ToolResult {
                    tool_use_id,
                    content,
                } => {
                    flush(role, &mut parts, &mut items);
                    items.push(json!({"type":"function_call_output","call_id":tool_use_id,"output":stringify(content)}));
                }
                // No empty text part for Moonshot: the endpoint refuses one ("text
                // content is empty"), live 2026-12-28.
                Block::Text { text } if vendor == Vendor::Moonshot && text.is_empty() => {}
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

fn chat_messages(params: &Chat, vendor: Vendor) -> Vec<Value> {
    let mut messages = Vec::new();
    if let Some(system) = params.system.as_deref().filter(|value| !value.is_empty()) {
        let content =
            if matches!(vendor, Vendor::Alibaba | Vendor::MiniMax) && params.cache_ttl.is_some() {
                json!([{"type":"text","text":system,"cache_control":{"type":"ephemeral"}}])
            } else {
                system.into()
            };
        messages.push(json!({"role":"system","content":content}));
    }
    for message in &params.messages {
        let role = message.role;
        let add_reasoning = |mut value: Value| {
            let deepseek_reasoning = vendor == Vendor::DeepSeek && params.thinking.is_some();
            let moonshot_reasoning = vendor == Vendor::Moonshot
                && (message
                    .reasoning
                    .as_deref()
                    .is_some_and(|text| !text.is_empty())
                    || !value["tool_calls"].is_null());
            if matches!(role, Role::Assistant) && (deepseek_reasoning || moonshot_reasoning) {
                value["reasoning_content"] =
                    message.reasoning.as_deref().unwrap_or_default().into();
            }
            value
        };
        let Content::Blocks(blocks) = &message.content else {
            messages.push(add_reasoning(
                json!({"role":role,"content":message.content}),
            ));
            continue;
        };
        if matches!(role, Role::System) && matches!(vendor, Vendor::OpenAi | Vendor::Local) {
            messages.push(json!({"role":"system","content":""}));
            continue;
        }
        let mut parts = Vec::new();
        let mut calls = Vec::new();
        let mut results = Vec::new();
        for block in blocks {
            match block {
                Block::ToolUse {
                    id, name, input, ..
                } => {
                    let input = match vendor {
                        Vendor::Xai => input.to_string(),
                        Vendor::Alibaba
                        | Vendor::OpenAi
                        | Vendor::DeepSeek
                        | Vendor::Local
                        | Vendor::MiniMax
                        | Vendor::Moonshot
                        | Vendor::Zhipu => arguments(input),
                    };
                    calls.push(json!({"id":id,"type":"function","function":{"name":name,"arguments":input}}));
                }
                Block::ToolResult {
                    tool_use_id,
                    content,
                } => results.push(
                    json!({"role":"tool","tool_call_id":tool_use_id,"content":stringify(content)}),
                ),
                _ => parts.push(part(block, role, Api::ChatCompletions)),
            }
        }
        if !results.is_empty() {
            messages.extend(results);
            if !parts.is_empty() {
                messages.push(add_reasoning(json!({"role":role,"content":parts})));
            }
        } else if !calls.is_empty() {
            let content = if parts.is_empty() {
                Value::Null
            } else {
                Value::Array(parts)
            };
            messages.push(add_reasoning(
                json!({"role":"assistant","content":content,"tool_calls":calls}),
            ));
        } else {
            let content = if parts.len() == 1 && parts[0]["type"] == "text" {
                parts.remove(0)["text"].clone()
            } else {
                Value::Array(parts)
            };
            messages.push(add_reasoning(json!({"role":role,"content":content})));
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
