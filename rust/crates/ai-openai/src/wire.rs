use std::collections::BTreeMap;

use molecule_api::ai::{Event, ResponseMeta, Usage};
use molecule_api::http::HttpError;
use molecule_api_http::ai_transport::{GENERAL_ERROR, api_error};
use serde::{Deserialize, Deserializer};
use serde_json::{Value, json};

use crate::request::{replayable, signature};
use crate::{Api, Vendor};

const MAX_TOOL_CALLS: usize = 64;
const MAX_TOOL_INPUT: usize = 1024 * 1024;

#[derive(Default)]
struct Pending {
    id: String,
    name: String,
    arguments: String,
    started: bool,
}

impl Pending {
    fn update(&mut self, call: &ToolCall, events: &mut Vec<Event>) -> Result<(), HttpError> {
        if let Some(id) = &call.id {
            self.id.clone_from(id);
        }
        if let Some(name) = call
            .function
            .as_ref()
            .and_then(|function| function.name.as_ref())
        {
            self.name.clone_from(name);
        }
        if !self.started && !self.id.is_empty() && !self.name.is_empty() {
            self.started = true;
            events.push(Event::ToolUseStart {
                id: self.id.clone(),
                name: self.name.clone(),
            });
        }
        if let Some(arguments) = call
            .function
            .as_ref()
            .and_then(|function| function.arguments.as_ref())
            .filter(|arguments| !arguments.is_empty())
        {
            if arguments.len() > MAX_TOOL_INPUT - self.arguments.len() {
                return Err(HttpError::InvalidResponse);
            }
            self.arguments.push_str(arguments);
            events.push(Event::ToolInputDelta {
                id: self.id.clone(),
                chars: arguments.encode_utf16().count(),
                text: Some(arguments.clone()),
            });
        }
        Ok(())
    }
}

#[derive(Deserialize)]
struct ToolCall {
    index: Option<u32>,
    id: Option<String>,
    function: Option<Function>,
}

#[derive(Deserialize)]
struct Function {
    name: Option<String>,
    arguments: Option<String>,
}

#[derive(Default, Deserialize)]
struct Delta {
    content: Option<String>,
    reasoning_content: Option<String>,
    reasoning: Option<String>,
    #[serde(default)]
    tool_calls: Vec<ToolCall>,
}

#[derive(Deserialize)]
struct Choice {
    #[serde(default)]
    delta: Delta,
    message: Option<Delta>,
    finish_reason: Option<String>,
}

#[derive(Deserialize)]
struct ChatReply {
    #[serde(default)]
    choices: Vec<Choice>,
    usage: Option<ChatUsage>,
}

#[derive(Default, Deserialize)]
#[serde(default)]
struct ChatUsage {
    prompt_tokens: Option<u64>,
    completion_tokens: Option<u64>,
    prompt_cache_hit_tokens: Option<u64>,
    prompt_cache_miss_tokens: Option<u64>,
    prompt_tokens_details: Option<InputDetails>,
    completion_tokens_details: Option<OutputDetails>,
    tool_search: Option<u64>,
    server_tool_use: Option<DeepSeekToolUsage>,
}

#[derive(Deserialize)]
struct DeepSeekToolUsage {
    tool_search: Option<u64>,
}

impl ChatUsage {
    fn update(&mut self, usage: Self, vendor: Vendor) {
        self.prompt_tokens = usage.prompt_tokens.or(self.prompt_tokens);
        self.completion_tokens = usage.completion_tokens.or(self.completion_tokens);
        self.prompt_cache_hit_tokens = usage
            .prompt_cache_hit_tokens
            .or(self.prompt_cache_hit_tokens);
        self.prompt_cache_miss_tokens = usage
            .prompt_cache_miss_tokens
            .or(self.prompt_cache_miss_tokens);
        if let Some(mut details) = usage.prompt_tokens_details {
            if vendor == Vendor::DeepSeek && details.cached_tokens.is_none() {
                details.cached_tokens = self
                    .prompt_tokens_details
                    .as_ref()
                    .and_then(|prior| prior.cached_tokens);
            }
            if vendor == Vendor::Alibaba
                && let Some(prior) = &self.prompt_tokens_details
            {
                if details.cached_tokens.flatten().unwrap_or_default() == 0 {
                    details.cached_tokens = prior.cached_tokens;
                }
                if details.alibaba_cache_writes() == 0 {
                    details.cache_creation_input_tokens = prior.cache_creation_input_tokens;
                    details.cache_write_tokens = prior.cache_write_tokens;
                }
            }
            self.prompt_tokens_details = Some(details);
        }
        if let Some(mut details) = usage.completion_tokens_details {
            if vendor == Vendor::DeepSeek && details.reasoning_tokens.is_none() {
                details.reasoning_tokens = self
                    .completion_tokens_details
                    .as_ref()
                    .and_then(|prior| prior.reasoning_tokens);
            }
            self.completion_tokens_details = Some(details);
        }
        self.tool_search = usage.tool_search.or(self.tool_search);
        if usage.server_tool_use.is_some() {
            self.server_tool_use = usage.server_tool_use;
        }
    }
}

#[derive(Default, Deserialize)]
#[serde(default)]
struct ResponseUsage {
    input_tokens: u64,
    output_tokens: u64,
    input_tokens_details: Option<InputDetails>,
    output_tokens_details: Option<OutputDetails>,
    server_side_tool_usage_details: Option<ToolUsage>,
}

#[derive(Deserialize)]
struct ToolUsage {
    web_search_calls: Option<u64>,
}

#[derive(Default, Deserialize)]
#[serde(default)]
struct InputDetails {
    #[serde(deserialize_with = "present_count")]
    cached_tokens: Option<Option<u64>>,
    cache_creation_input_tokens: Option<i64>,
    cache_write_tokens: u64,
}

impl InputDetails {
    fn alibaba_cache_writes(&self) -> u64 {
        self.cache_creation_input_tokens
            .map_or(self.cache_write_tokens, |created| {
                u64::try_from(created).unwrap_or_default()
            })
    }
}

#[derive(Deserialize)]
struct OutputDetails {
    #[serde(default, deserialize_with = "present_count")]
    reasoning_tokens: Option<Option<u64>>,
}

// An omitted count retains the earlier frame, while an explicit null clears it.
fn present_count<'de, D: Deserializer<'de>>(
    deserializer: D,
) -> Result<Option<Option<u64>>, D::Error> {
    Option::deserialize(deserializer).map(Some)
}

fn chat_usage(usage: &ChatUsage, vendor: Vendor) -> Usage {
    let cached = usage
        .prompt_tokens_details
        .as_ref()
        .and_then(|details| details.cached_tokens.flatten())
        .unwrap_or_default();
    let reasoning = usage
        .completion_tokens_details
        .as_ref()
        .and_then(|details| details.reasoning_tokens.flatten());
    let reasoning_extra = if vendor == Vendor::Xai {
        reasoning.unwrap_or_default()
    } else {
        0
    };
    let cached = if vendor == Vendor::DeepSeek {
        usage.prompt_cache_hit_tokens.unwrap_or(cached)
    } else {
        cached
    };
    let written = if vendor == Vendor::Alibaba {
        usage
            .prompt_tokens_details
            .as_ref()
            .map_or(0, InputDetails::alibaba_cache_writes)
    } else {
        0
    };
    let input = usage
        .prompt_tokens
        .unwrap_or_default()
        .saturating_sub(cached)
        .saturating_sub(written);
    let (input, searches) = if vendor == Vendor::DeepSeek {
        let count = usage
            .server_tool_use
            .as_ref()
            .and_then(|usage| usage.tool_search)
            .or(usage.tool_search)
            .filter(|count| *count > 0);
        (usage.prompt_cache_miss_tokens.unwrap_or(input), count)
    } else {
        (input, None)
    };
    let completion = usage.completion_tokens.unwrap_or_default();
    Usage {
        input_tokens: input,
        output_tokens: completion.saturating_add(reasoning_extra),
        reasoning_output_tokens: reasoning,
        metered_output_tokens: (reasoning_extra > 0).then_some(completion),
        cache_read_input_tokens: (cached > 0
            || !matches!(
                vendor,
                Vendor::Alibaba | Vendor::MiniMax | Vendor::Moonshot | Vendor::Zhipu
            ))
        .then_some(cached),
        cache_creation_input_tokens: (written > 0).then_some(written),
        web_search_requests: searches,
        ..Usage::default()
    }
}

fn response_usage(response: &Value, searches: u64, vendor: Vendor) -> Result<Usage, HttpError> {
    let value = &response["usage"];
    let usage = if value.is_null() {
        ResponseUsage::default()
    } else {
        parse(value.clone())?
    };
    let InputDetails {
        cached_tokens,
        mut cache_write_tokens,
        ..
    } = usage.input_tokens_details.unwrap_or_default();
    let cached_tokens = cached_tokens.flatten().unwrap_or_default();
    let searches = match vendor {
        Vendor::Xai => {
            cache_write_tokens = 0;
            usage
                .server_side_tool_usage_details
                .and_then(|usage| usage.web_search_calls)
                .unwrap_or_default()
        }
        Vendor::Alibaba => response["tool_usage"]["web_search"]["num_requests"]
            .as_u64()
            .or_else(|| value["x_tools"]["web_search"]["count"].as_u64())
            .unwrap_or(searches),
        Vendor::MiniMax => {
            cache_write_tokens = 0;
            searches
        }
        _ => searches,
    };
    Ok(Usage {
        input_tokens: usage
            .input_tokens
            .saturating_sub(cached_tokens)
            .saturating_sub(cache_write_tokens),
        output_tokens: usage.output_tokens,
        reasoning_output_tokens: usage
            .output_tokens_details
            .and_then(|detail| detail.reasoning_tokens.flatten()),
        cache_read_input_tokens: Some(cached_tokens),
        cache_creation_input_tokens: (cache_write_tokens > 0).then_some(cache_write_tokens),
        web_search_requests: (searches > 0).then_some(searches),
        ..Usage::default()
    })
}

pub(crate) struct State {
    model: String,
    vendor: Vendor,
    end_user: Option<String>,
    provider: ResponseMeta,
    chat_calls: BTreeMap<u32, Pending>,
    response_calls: BTreeMap<String, (String, String)>,
    replay: Vec<Value>,
    searches: u64,
    usage: Option<Usage>,
    chat_usage: ChatUsage,
    terminal: bool,
}

impl State {
    pub(crate) fn new(
        model: String,
        request_id: String,
        end_user: Option<String>,
        endpoint: String,
        vendor: Vendor,
    ) -> Self {
        Self {
            model,
            vendor,
            end_user,
            provider: ResponseMeta {
                request_id: Some(request_id),
                endpoint: Some(endpoint),
                ..ResponseMeta::default()
            },
            chat_calls: BTreeMap::new(),
            response_calls: BTreeMap::new(),
            replay: Vec::new(),
            searches: 0,
            usage: None,
            chat_usage: ChatUsage::default(),
            terminal: false,
        }
    }

    pub(crate) fn trace(&mut self, trace_id: Option<String>) {
        self.provider.trace_id = trace_id;
    }

    fn metadata(&mut self, data: &Value, envelope: &Value) -> Result<(), HttpError> {
        let echoed_request = if self.vendor == Vendor::MiniMax {
            envelope["metadata"]["mol_request_id"].as_str()
        } else {
            None
        }
        .or_else(|| data["request_id"].as_str())
        .or_else(|| data["requestId"].as_str());
        let echoed_user = envelope["user"]
            .as_str()
            .or_else(|| envelope["safety_identifier"].as_str());
        if echoed_request.is_some_and(|id| self.provider.request_id.as_deref() != Some(id))
            || echoed_user
                .zip(self.end_user.as_deref())
                .is_some_and(|(echoed, requested)| echoed != requested)
        {
            return Err(HttpError::InvalidResponse);
        }
        if let Some(id) = envelope["id"].as_str() {
            self.provider.response_id = Some(id.to_owned());
        }
        if let Some(model) = envelope["model"].as_str() {
            self.provider.model = Some(model.to_owned());
        }
        Ok(())
    }

    pub(crate) fn observe_chat_metadata(&mut self, event: &Value) -> Result<(), HttpError> {
        self.metadata(event, event)
    }

    pub(crate) fn handle(&mut self, api: Api, event: Value) -> Result<Vec<Event>, HttpError> {
        let mut events = Vec::new();
        match api {
            Api::ChatCompletions => {
                self.observe_chat_metadata(&event)?;
                self.observe_zhipu_search(&event);
                let reply: ChatReply = parse(event)?;
                if let Some(usage) = reply.usage {
                    self.chat_usage.update(usage, self.vendor);
                    self.usage = Some(chat_usage(&self.chat_usage, self.vendor));
                }
                for choice in reply.choices {
                    let delta = choice.delta;
                    let reasoning = if self.vendor == Vendor::Local {
                        delta
                            .reasoning_content
                            .as_deref()
                            .filter(|value| !value.is_empty())
                            .or(delta.reasoning.as_deref())
                    } else {
                        delta.reasoning_content.as_deref()
                    };
                    text(&mut events, reasoning, true);
                    text(&mut events, delta.content.as_deref(), false);
                    for call in &delta.tool_calls {
                        if call.index.unwrap_or(0) as usize >= MAX_TOOL_CALLS {
                            return Err(HttpError::InvalidResponse);
                        }
                        self.chat_calls
                            .entry(call.index.unwrap_or(0))
                            .or_default()
                            .update(call, &mut events)?;
                    }
                    if let Some(reason) = choice.finish_reason.as_deref() {
                        if self.vendor.checked_tools() && !matches!(reason, "tool_calls" | "stop") {
                            let message = if reason == "length" {
                                "AI response reached the output token limit before completion."
                            } else {
                                "AI response ended before completion. Please try again."
                            };
                            events.push(api_error(message));
                            return Ok(events);
                        }
                        if self.vendor.checked_tools()
                            && reason == "tool_calls"
                            && self.chat_calls.is_empty()
                        {
                            return Err(HttpError::InvalidResponse);
                        }
                        self.terminal = true;
                    }
                }
            }
            Api::Responses => {
                let response = &event["response"];
                self.metadata(&event, response)?;
                let item = &event["item"];
                match event["type"].as_str() {
                    Some("response.output_text.delta") => {
                        text(&mut events, event["delta"].as_str(), false)
                    }
                    Some(
                        "response.reasoning_summary_text.delta" | "response.reasoning_text.delta",
                    ) => text(&mut events, event["delta"].as_str(), true),
                    Some("response.output_item.added") if item["type"] == "web_search_call" => {
                        self.searches += 1;
                        let mut usage = self.usage.clone().unwrap_or_default();
                        usage.web_search_requests = Some(self.searches);
                        events.push(Event::Usage { usage });
                    }
                    Some("response.output_item.added") if item["type"] == "function_call" => {
                        if self.response_calls.len() >= MAX_TOOL_CALLS {
                            return Err(HttpError::InvalidResponse);
                        }
                        let id = string(item, "call_id");
                        let name = string(item, "name");
                        if self.vendor == Vendor::Moonshot && (id.is_empty() || name.is_empty()) {
                            return Err(HttpError::InvalidResponse);
                        }
                        self.response_calls
                            .insert(string(item, "id"), (id.clone(), name.clone()));
                        events.push(Event::ToolUseStart { id, name });
                    }
                    Some("response.function_call_arguments.delta") => {
                        if let Some((id, _)) = event["item_id"]
                            .as_str()
                            .and_then(|item| self.response_calls.get(item))
                        {
                            if let Some(delta) = event["delta"].as_str() {
                                events.push(Event::ToolInputDelta {
                                    id: id.clone(),
                                    chars: delta.encode_utf16().count(),
                                    text: Some(delta.to_owned()),
                                });
                            }
                        }
                    }
                    Some("response.output_item.done") => {
                        self.response_calls
                            .remove(item["id"].as_str().unwrap_or_default());
                        self.response_item(item, &mut events, false)?;
                    }
                    Some("response.completed" | "response.incomplete") => {
                        self.usage = Some(response_usage(response, self.searches, self.vendor)?);
                        self.terminal = true;
                    }
                    _ => {}
                }
            }
        }
        if events.is_empty() {
            events.push(Event::KeepAlive);
        }
        Ok(events)
    }

    pub(crate) fn non_streaming(&mut self, api: Api, data: Value) -> Result<Vec<Event>, HttpError> {
        self.metadata(&data, &data)?;
        let mut events = Vec::new();
        match api {
            Api::ChatCompletions => {
                self.observe_zhipu_search(&data);
                let reply: ChatReply = parse(data)?;
                if self.vendor == Vendor::DeepSeek {
                    return self.deepseek_json(reply);
                }
                let choice = reply.choices.into_iter().next();
                let incomplete = choice
                    .as_ref()
                    .and_then(|choice| choice.finish_reason.as_deref())
                    .filter(|reason| {
                        self.vendor.checked_tools() && !matches!(*reason, "tool_calls" | "stop")
                    });
                if let Some(reason) = incomplete {
                    let message = if reason == "length" {
                        "AI response reached the output token limit before completion."
                    } else {
                        "AI response ended before completion. Please try again."
                    };
                    return Ok(vec![api_error(message)]);
                }
                if let Some(message) = choice.and_then(|choice| choice.message) {
                    let reasoning = if self.vendor == Vendor::Local {
                        message
                            .reasoning_content
                            .as_deref()
                            .filter(|value| !value.is_empty())
                            .or(message.reasoning.as_deref())
                    } else {
                        message.reasoning_content.as_deref()
                    };
                    text(&mut events, reasoning, true);
                    text(&mut events, message.content.as_deref(), false);
                    events.extend(complete_chat_tools(message.tool_calls, self.vendor)?);
                } else if self.vendor.checked_tools() {
                    return Err(HttpError::InvalidResponse);
                }
                self.usage = Some(chat_usage(&reply.usage.unwrap_or_default(), self.vendor));
            }
            Api::Responses => {
                let items = data["output"]
                    .as_array()
                    .ok_or(HttpError::InvalidResponse)?;
                for item in items {
                    self.response_item(item, &mut events, true)?;
                }
                self.usage = Some(response_usage(&data, self.searches, self.vendor)?);
            }
        }
        self.terminal = true;
        events.extend(self.complete(api, false)?);
        Ok(events)
    }

    fn deepseek_json(&mut self, reply: ChatReply) -> Result<Vec<Event>, HttpError> {
        let choice = reply
            .choices
            .into_iter()
            .next()
            .ok_or(HttpError::InvalidResponse)?;
        let message = choice.message.ok_or(HttpError::InvalidResponse)?;
        let mut events = Vec::new();
        text(&mut events, message.reasoning_content.as_deref(), true);
        text(&mut events, message.content.as_deref(), false);
        let reason = choice.finish_reason.as_deref();
        match reason {
            Some("tool_calls") if message.tool_calls.is_empty() => {
                events.push(api_error(GENERAL_ERROR));
                return Ok(events);
            }
            Some("stop" | "tool_calls") => {}
            Some("length") => {
                events.push(api_error(
                    "AI response reached the output token limit before completion.",
                ));
                return Ok(events);
            }
            _ => {
                events.push(api_error(
                    "AI response ended before completion. Please try again.",
                ));
                return Ok(events);
            }
        }
        let Ok(tools) = complete_chat_tools(message.tool_calls, self.vendor) else {
            events.push(api_error(GENERAL_ERROR));
            return Ok(events);
        };
        events.extend(tools);
        self.usage = Some(chat_usage(&reply.usage.unwrap_or_default(), self.vendor));
        self.terminal = true;
        events.extend(self.complete(Api::ChatCompletions, false)?);
        Ok(events)
    }

    fn response_item(
        &mut self,
        item: &Value,
        events: &mut Vec<Event>,
        full: bool,
    ) -> Result<(), HttpError> {
        if replayable(item) {
            if self.replay.len() >= MAX_TOOL_CALLS {
                return Err(HttpError::InvalidResponse);
            }
            if full && item["type"] == "web_search_call" {
                self.searches += 1;
            }
            if full && item["type"] == "reasoning" {
                if self.vendor == Vendor::MiniMax {
                    for part in item["content"].as_array().into_iter().flatten() {
                        if part["type"] == "reasoning_text" {
                            text(events, part["text"].as_str(), true);
                        }
                    }
                } else if self.vendor == Vendor::Xai {
                    let summary = item["summary"]
                        .as_array()
                        .into_iter()
                        .flatten()
                        .filter_map(|part| part["text"].as_str())
                        .collect::<String>();
                    let trimmed = summary.trim();
                    if !trimmed.is_empty() {
                        text(events, Some(trimmed), true);
                    }
                }
            }
            if self.vendor != Vendor::MiniMax {
                self.replay.push(item.clone());
            }
        } else if item["type"] == "function_call" {
            let id = string(item, "call_id");
            let name = string(item, "name");
            let input = tool_args(item["arguments"].as_str(), self.vendor)?;
            if self.vendor == Vendor::Moonshot && (id.is_empty() || name.is_empty()) {
                return Err(HttpError::InvalidResponse);
            }
            events.push(Event::ToolUse {
                id,
                name,
                input,
                signature: signature(&self.model, &mut self.replay, self.vendor),
            });
        } else if full && item["type"] == "message" {
            for part in item["content"].as_array().into_iter().flatten() {
                if part["type"] == "output_text" {
                    text(events, part["text"].as_str(), false);
                }
            }
        }
        Ok(())
    }

    pub(crate) fn finish_marker(&mut self, api: Api) {
        if api == Api::ChatCompletions && self.vendor != Vendor::DeepSeek {
            self.terminal = true;
        }
    }

    fn observe_zhipu_search(&mut self, value: &Value) {
        if self.vendor == Vendor::Zhipu
            && value["web_search"]
                .as_array()
                .is_some_and(|results| !results.is_empty())
        {
            self.searches = 1;
        }
    }

    pub(crate) fn complete(&mut self, api: Api, streaming: bool) -> Result<Vec<Event>, HttpError> {
        if !self.terminal || api == Api::Responses && !self.response_calls.is_empty() {
            return Err(HttpError::InvalidResponse);
        }
        let mut events = Vec::new();
        for (_, pending) in std::mem::take(&mut self.chat_calls) {
            if !pending.started {
                return Err(HttpError::InvalidResponse);
            }
            let input = tool_args(Some(&pending.arguments), self.vendor)?;
            events.push(Event::ToolUse {
                id: pending.id,
                name: pending.name,
                input,
                signature: None,
            });
        }
        let mut usage = self
            .usage
            .take()
            .unwrap_or_else(|| chat_usage(&ChatUsage::default(), self.vendor));
        if self.vendor == Vendor::Zhipu && self.searches > 0 {
            usage.web_search_requests = Some(self.searches);
        }
        events.push(Event::Done {
            usage,
            provider: (streaming || self.vendor == Vendor::Local).then(|| self.provider.clone()),
        });
        Ok(events)
    }
}

fn string(item: &Value, key: &str) -> String {
    item[key].as_str().unwrap_or_default().to_owned()
}

fn text(events: &mut Vec<Event>, value: Option<&str>, reasoning: bool) {
    if let Some(value) = value.filter(|value| !value.is_empty()) {
        let content = value.to_owned();
        events.push(if reasoning {
            Event::Thinking { content }
        } else {
            Event::Text { content }
        });
    }
}

fn args(value: Option<&str>) -> Value {
    value
        .and_then(|value| serde_json::from_str(value).ok())
        .unwrap_or_else(|| json!({}))
}

fn complete_chat_tools(calls: Vec<ToolCall>, vendor: Vendor) -> Result<Vec<Event>, HttpError> {
    calls
        .into_iter()
        .map(|call| {
            let id = call.id.unwrap_or_default();
            let (name, arguments) = call
                .function
                .map_or((None, None), |function| (function.name, function.arguments));
            let name = name.unwrap_or_default();
            let input = tool_args(arguments.as_deref(), vendor)?;
            if vendor.checked_tools() && (id.is_empty() || name.is_empty()) {
                return Err(HttpError::InvalidResponse);
            }
            Ok(Event::ToolUse {
                id,
                name,
                input,
                signature: None,
            })
        })
        .collect()
}

fn tool_args(value: Option<&str>, vendor: Vendor) -> Result<Value, HttpError> {
    if !vendor.checked_tools() {
        return Ok(args(value));
    }
    let input: Value =
        serde_json::from_str(value.unwrap_or_default()).map_err(|_| HttpError::InvalidResponse)?;
    if input.is_object() {
        Ok(input)
    } else {
        Err(HttpError::InvalidResponse)
    }
}

fn parse<T: serde::de::DeserializeOwned>(data: Value) -> Result<T, HttpError> {
    serde_json::from_value(data).map_err(|_| HttpError::InvalidResponse)
}
