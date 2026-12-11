use std::collections::BTreeMap;

use molecule_api::ai::{Event, ResponseMeta, Speed, Usage};
use molecule_api::http::HttpError;
use serde_json::{Value, json};

const MAX_ACTIVE_BLOCKS: usize = 64;
const MAX_TOOL_INPUT: usize = 1024 * 1024;

struct Tool {
    id: String,
    name: String,
    initial: Value,
    arguments: String,
}

pub(crate) struct State {
    pub(crate) provider: ResponseMeta,
    user: Option<String>,
    usage: Usage,
    pending: BTreeMap<u64, Tool>,
    reported_searches: Option<u64>,
    observed_searches: u64,
    terminal: bool,
}

impl State {
    pub(crate) fn new(provider: ResponseMeta, user: Option<String>) -> Self {
        Self {
            provider,
            user,
            usage: Usage::default(),
            pending: BTreeMap::new(),
            reported_searches: None,
            observed_searches: 0,
            terminal: false,
        }
    }

    fn identity(&mut self, data: &Value, message: &Value) -> Result<(), HttpError> {
        let echoed_request = data["request_id"]
            .as_str()
            .or_else(|| data["requestId"].as_str());
        if echoed_request.is_some_and(|id| self.provider.request_id.as_deref() != Some(id))
            || message["metadata"]["user_id"]
                .as_str()
                .zip(self.user.as_deref())
                .is_some_and(|(echoed, requested)| echoed != requested)
        {
            return Err(HttpError::InvalidResponse);
        }
        if let Some(id) = message["id"].as_str() {
            self.provider.response_id = Some(id.to_owned());
        }
        if let Some(model) = message["model"].as_str() {
            self.provider.model = Some(model.to_owned());
        }
        Ok(())
    }

    fn update_usage(&mut self, usage: &Value) {
        if let Some(count) = usage["input_tokens"].as_u64().filter(|&count| count > 0) {
            self.usage.input_tokens = count;
        }
        if let Some(count) = usage["output_tokens"].as_u64() {
            self.usage.output_tokens = count;
        }
        if let Some(count) = usage["output_tokens_details"]["thinking_tokens"].as_u64() {
            self.usage.reasoning_output_tokens = Some(count);
        }
        if let Some(count) = usage["cache_creation_input_tokens"]
            .as_u64()
            .filter(|&count| count > 0)
        {
            self.usage.cache_creation_input_tokens = Some(count);
        }
        if let Some(count) = usage["cache_read_input_tokens"]
            .as_u64()
            .filter(|&count| count > 0)
        {
            self.usage.cache_read_input_tokens = Some(count);
        }
        if let Some(count) = usage["server_tool_use"]["web_search_requests"].as_u64() {
            self.reported_searches = Some(count);
        }
        let speed = usage["speed"]
            .as_str()
            .or_else(|| usage["service_tier"].as_str());
        match speed {
            Some("standard") => self.usage.speed = Some(Speed::Standard),
            Some("fast") => self.usage.speed = Some(Speed::Fast),
            _ => {}
        }
    }

    fn snapshot(&self) -> Usage {
        let searches = self.reported_searches.unwrap_or(self.observed_searches);
        Usage {
            web_search_requests: (searches != 0).then_some(searches),
            ..self.usage.clone()
        }
    }

    pub(crate) fn handle(&mut self, data: &Value) -> Result<Event, HttpError> {
        self.identity(data, &data["message"])?;
        let index = data["index"].as_u64();
        let frame = match data["type"].as_str() {
            Some("message_start" | "message_delta") => {
                let usage = if data["type"] == "message_start" {
                    &data["message"]["usage"]
                } else {
                    &data["usage"]
                };
                self.update_usage(usage);
                if usage.is_object() {
                    Event::Usage {
                        usage: self.snapshot(),
                    }
                } else {
                    Event::KeepAlive
                }
            }
            Some("content_block_start") => self.begin_block(index, &data["content_block"])?,
            Some("content_block_delta") => self.delta(index, &data["delta"])?,
            Some("content_block_stop") => {
                if let Some(tool) = index.and_then(|index| self.pending.remove(&index)) {
                    let input = if tool.arguments.is_empty() {
                        tool.initial
                    } else {
                        serde_json::from_str(&tool.arguments).unwrap_or_else(|_| json!({}))
                    };
                    Event::ToolUse {
                        id: tool.id,
                        name: tool.name,
                        input,
                        signature: None,
                    }
                } else {
                    Event::KeepAlive
                }
            }
            Some("message_stop") => {
                if !self.pending.is_empty() {
                    return Err(HttpError::InvalidResponse);
                }
                self.terminal = true;
                Event::Done {
                    usage: self.snapshot(),
                    provider: Some(self.provider.clone()),
                }
            }
            _ => Event::KeepAlive,
        };
        Ok(frame)
    }

    fn begin_block(&mut self, index: Option<u64>, block: &Value) -> Result<Event, HttpError> {
        match block["type"].as_str() {
            Some("tool_use") => {
                let index = index.ok_or(HttpError::InvalidResponse)?;
                if self.pending.len() >= MAX_ACTIVE_BLOCKS || self.pending.contains_key(&index) {
                    return Err(HttpError::InvalidResponse);
                }
                let id = string(block, "id").ok_or(HttpError::InvalidResponse)?;
                let name = string(block, "name").ok_or(HttpError::InvalidResponse)?;
                let initial = block.get("input").cloned().unwrap_or_else(|| json!({}));
                self.pending.insert(
                    index,
                    Tool {
                        id: id.clone(),
                        name: name.clone(),
                        initial,
                        arguments: String::new(),
                    },
                );
                Ok(Event::ToolUseStart { id, name })
            }
            Some("server_tool_use") if block["name"] == "web_search" => {
                self.observed_searches += 1;
                Ok(Event::Usage {
                    usage: self.snapshot(),
                })
            }
            Some("text") => {
                Ok(string(block, "text")
                    .map_or(Event::KeepAlive, |content| Event::Text { content }))
            }
            Some("thinking") => Ok(string(block, "thinking")
                .map_or(Event::KeepAlive, |content| Event::Thinking { content })),
            _ => Ok(Event::KeepAlive),
        }
    }

    fn delta(&mut self, index: Option<u64>, delta: &Value) -> Result<Event, HttpError> {
        match delta["type"].as_str() {
            Some("text_delta") => {
                Ok(string(delta, "text")
                    .map_or(Event::KeepAlive, |content| Event::Text { content }))
            }
            Some("thinking_delta") => Ok(string(delta, "thinking")
                .map_or(Event::KeepAlive, |content| Event::Thinking { content })),
            Some("input_json_delta") => {
                let Some(tool) = index.and_then(|index| self.pending.get_mut(&index)) else {
                    return Ok(Event::KeepAlive);
                };
                let text = string(delta, "partial_json").unwrap_or_default();
                if text.len() > MAX_TOOL_INPUT - tool.arguments.len() {
                    return Err(HttpError::InvalidResponse);
                }
                tool.arguments.push_str(&text);
                Ok(Event::ToolInputDelta {
                    id: tool.id.clone(),
                    chars: text.encode_utf16().count(),
                    text: Some(text),
                })
            }
            _ => Ok(Event::KeepAlive),
        }
    }

    pub(crate) fn complete(&self) -> bool {
        self.terminal
    }

    pub(crate) fn full(&mut self, data: &Value) -> Result<Vec<Event>, HttpError> {
        self.identity(data, data)?;
        self.update_usage(&data["usage"]);
        let mut events = Vec::new();
        for block in data["content"]
            .as_array()
            .ok_or(HttpError::InvalidResponse)?
        {
            match block["type"].as_str() {
                Some("text") => {
                    if let Some(content) = string(block, "text") {
                        events.push(Event::Text { content });
                    }
                }
                Some("thinking") => {
                    if let Some(content) = string(block, "thinking") {
                        events.push(Event::Thinking { content });
                    }
                }
                Some("tool_use") => events.push(Event::ToolUse {
                    id: string(block, "id").ok_or(HttpError::InvalidResponse)?,
                    name: string(block, "name").ok_or(HttpError::InvalidResponse)?,
                    input: block.get("input").cloned().unwrap_or_else(|| json!({})),
                    signature: None,
                }),
                _ => {}
            }
        }
        events.push(Event::Done {
            usage: self.snapshot(),
            provider: None,
        });
        Ok(events)
    }
}

fn string(value: &Value, field: &str) -> Option<String> {
    value[field]
        .as_str()
        .filter(|value| !value.is_empty())
        .map(str::to_owned)
}
