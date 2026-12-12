use molecule_api::ai::{Block, CacheTtl, Chat, Content, Role, Speed, ToolChoice};
use serde_json::{Value, json};

pub(crate) fn body(params: &mut Chat, model: &str, max_tokens: u32) -> (Value, String) {
    let mut body = std::mem::take(&mut params.extra_body);
    for managed in [
        "model",
        "max_tokens",
        "messages",
        "tools",
        "tool_choice",
        "stream",
        "system",
        "metadata",
        "thinking",
        "output_config",
        "speed",
        "cache_control",
    ] {
        body.remove(managed);
    }
    let mut system = Vec::new();
    if let Some(prompt) = params.system.as_deref().filter(|prompt| !prompt.is_empty()) {
        system.push(prompt);
    }
    let mut messages = Vec::new();
    for message in &params.messages {
        if matches!(message.role, Role::System) {
            match &message.content {
                Content::Text(text) => system.push(text.as_str()),
                Content::Blocks(blocks) => system.extend(blocks.iter().filter_map(|block| {
                    if let Block::Text { text } = block {
                        Some(text.as_str())
                    } else {
                        None
                    }
                })),
            }
            continue;
        }
        let content = match &message.content {
            Content::Text(text) => Value::String(text.clone()),
            Content::Blocks(blocks) => Value::Array(blocks.iter().map(part).collect()),
        };
        messages.push(json!({"role":message.role,"content":content}));
    }
    body.insert("model".to_owned(), model.into());
    body.insert("max_tokens".to_owned(), max_tokens.into());
    body.insert("messages".to_owned(), Value::Array(messages));
    let cache = params.cache_ttl.map(|ttl| match ttl {
        CacheTtl::Default => json!({"type":"ephemeral"}),
        CacheTtl::FiveMinutes => json!({"type":"ephemeral","ttl":"5m"}),
        CacheTtl::OneHour => json!({"type":"ephemeral","ttl":"1h"}),
    });
    if let Some(cache) = &cache {
        body.insert("cache_control".to_owned(), cache.clone());
    }
    if !system.is_empty() {
        let text = system.join("\n\n");
        let value = match &cache {
            Some(cache) => json!([{"type":"text","text":text,"cache_control":cache}]),
            None => Value::String(text),
        };
        body.insert("system".to_owned(), value);
    }
    let mut tools = params.tools.iter().map(|tool| json!({"name":tool.name,"description":tool.description,"input_schema":tool.input_schema})).collect::<Vec<_>>();
    tools.extend(params.server_tools.iter().map(|tool| {
        let mut options = tool.options.clone();
        options.insert("type".to_owned(), tool.kind.as_str().into());
        options.insert("name".to_owned(), tool.name.as_str().into());
        Value::Object(options)
    }));
    if let Some(last) = tools.last_mut() {
        if let Some(cache) = cache {
            last["cache_control"] = cache;
        }
        body.insert("tools".to_owned(), Value::Array(tools));
        match &params.tool_choice {
            ToolChoice::Auto => {}
            ToolChoice::Required => {
                body.insert("tool_choice".to_owned(), json!({"type":"any"}));
            }
            ToolChoice::Named(name) => {
                body.insert("tool_choice".to_owned(), json!({"type":"tool","name":name}));
            }
        }
    }
    if params.stream {
        body.insert("stream".to_owned(), true.into());
    }
    if let Some(user) = params
        .end_user_id
        .as_deref()
        .filter(|user| !user.is_empty())
    {
        body.insert("metadata".to_owned(), json!({"user_id":user}));
    }
    let mut beta = Vec::new();
    if let Some(thinking) = &params.thinking {
        body.remove("temperature");
        if let Some(effort) = thinking
            .effort
            .as_deref()
            .filter(|effort| !effort.is_empty())
        {
            body.insert("thinking".to_owned(), json!({"type":"adaptive"}));
            body.insert("output_config".to_owned(), json!({"effort":effort}));
        } else {
            body.insert(
                "thinking".to_owned(),
                json!({"type":"enabled","budget_tokens":thinking.budget_tokens}),
            );
            beta.push("interleaved-thinking-2025-05-14");
        }
    } else if let Some(temperature) = params.temperature {
        body.insert("temperature".to_owned(), json!(temperature));
    }
    if params.speed == Some(Speed::Fast) {
        body.insert("speed".to_owned(), "fast".into());
        beta.push("fast-mode-2026-02-01");
    }
    (Value::Object(body), beta.join(","))
}

fn part(block: &Block) -> Value {
    match block {
        Block::Text { text } => json!({"type":"text","text":text}),
        Block::Image { media_type, data } => {
            json!({"type":"image","source":{"type":"base64","media_type":media_type,"data":data}})
        }
        Block::Document {
            media_type, data, ..
        } => {
            json!({"type":"document","source":{"type":"base64","media_type":media_type,"data":data}})
        }
        Block::Audio { media_type, .. } => {
            json!({"type":"text","text":format!("[Audio attachment ({media_type}) — not supported by this provider]")})
        }
        Block::Video { media_type, .. } => {
            json!({"type":"text","text":format!("[Video attachment ({media_type}) — not supported by this provider]")})
        }
        Block::ToolUse {
            id, name, input, ..
        } => json!({"type":"tool_use","id":tool_id(id),"name":name,"input":input}),
        Block::ToolResult {
            tool_use_id,
            content,
        } => json!({"type":"tool_result","tool_use_id":tool_id(tool_use_id),"content":content}),
    }
}

/// Normalize a cross-provider tool ID while preserving tool-result correspondence.
pub fn tool_id(value: &str) -> String {
    fn valid(unit: u16) -> bool {
        u8::try_from(unit)
            .is_ok_and(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))
    }
    if !value.is_empty() && value.encode_utf16().all(valid) {
        return value.to_owned();
    }
    let mut prefix = String::new();
    let mut hash = 0x811c_9dc5_u32;
    for unit in value.encode_utf16() {
        prefix.push(if valid(unit) { unit as u8 as char } else { '_' });
        hash = (hash ^ u32::from(unit)).wrapping_mul(0x0100_0193);
    }
    format!("{prefix}_{hash:08x}")
}
