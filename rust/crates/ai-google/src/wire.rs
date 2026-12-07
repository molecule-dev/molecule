use molecule_api::ai::{Event, ResponseMeta, Usage};
use molecule_api::http::HttpError;
use serde_json::{Value, json};

#[derive(Default)]
pub(crate) struct State {
    input: u64,
    candidates: u64,
    reasoning: Option<u64>,
    cached: u64,
    tool_calls: u64,
    invoked_queries: u64,
    grounded_queries: u64,
    pub(crate) complete: bool,
    pub(crate) response: ResponseMeta,
}

impl State {
    pub(crate) fn new(response: ResponseMeta) -> Self {
        Self {
            response,
            ..Self::default()
        }
    }

    pub(crate) fn update(
        &mut self,
        data: &Value,
        end_user: Option<&str>,
        stream: bool,
    ) -> Result<Vec<Event>, HttpError> {
        if data["user"]
            .as_str()
            .zip(end_user)
            .is_some_and(|(echoed, requested)| echoed != requested)
        {
            return Err(HttpError::InvalidResponse);
        }
        if let Some(model) = data["modelVersion"].as_str() {
            self.response.model = Some(model.to_owned());
        }
        if let Some(id) = data["responseId"].as_str() {
            self.response.response_id = Some(id.to_owned());
        }
        let searches = self.queries();
        let mut events = Vec::new();
        for candidate in data["candidates"].as_array().into_iter().flatten() {
            if let Some(queries) = candidate["groundingMetadata"]["webSearchQueries"].as_array() {
                self.grounded_queries = self.grounded_queries.max(queries.len() as u64);
            }
            for part in candidate["content"]["parts"]
                .as_array()
                .into_iter()
                .flatten()
            {
                self.part(part, &mut events);
            }
            if candidate["finishReason"]
                .as_str()
                .is_some_and(|reason| reason != "FINISH_REASON_UNSPECIFIED")
            {
                self.complete = true;
            }
        }
        let usage = &data["usageMetadata"];
        self.input = usage["promptTokenCount"].as_u64().unwrap_or(self.input);
        self.candidates = usage["candidatesTokenCount"]
            .as_u64()
            .unwrap_or(self.candidates);
        self.reasoning = usage["thoughtsTokenCount"].as_u64().or(self.reasoning);
        self.cached = usage["cachedContentTokenCount"]
            .as_u64()
            .unwrap_or(self.cached);
        if stream && (usage.is_object() || self.queries() > searches) {
            events.push(Event::Usage {
                usage: self.usage(),
            });
        }
        Ok(events)
    }

    pub(crate) fn done(self) -> Event {
        Event::Done {
            usage: self.usage(),
            provider: Some(self.response),
        }
    }

    fn queries(&self) -> u64 {
        self.invoked_queries.max(self.grounded_queries)
    }

    fn usage(&self) -> Usage {
        let reasoning = self.reasoning.unwrap_or_default();
        let queries = self.queries();
        Usage {
            input_tokens: self.input.saturating_sub(self.cached),
            output_tokens: self.candidates.saturating_add(reasoning),
            metered_output_tokens: (reasoning > 0).then_some(self.candidates),
            reasoning_output_tokens: self.reasoning,
            cache_read_input_tokens: (self.cached > 0).then_some(self.cached),
            web_search_requests: (queries > 0).then_some(queries),
            ..Usage::default()
        }
    }

    fn part(&mut self, part: &Value, events: &mut Vec<Event>) {
        if let Some(text) = part["text"].as_str().filter(|text| !text.is_empty()) {
            let content = text.to_owned();
            events.push(if part["thought"] == true {
                Event::Thinking { content }
            } else {
                Event::Text { content }
            });
        } else if part["toolCall"]["toolType"] == "GOOGLE_SEARCH_WEB" {
            let count = part["toolCall"]["args"]["queries"]
                .as_array()
                .map_or(1, |queries| queries.len() as u64);
            self.invoked_queries = self.invoked_queries.saturating_add(count);
        } else if let Some(name) = part["functionCall"]["name"]
            .as_str()
            .filter(|text| !text.is_empty())
        {
            self.tool_calls = self.tool_calls.saturating_add(1);
            let id = format!("call_{}", self.tool_calls);
            let name = name.to_owned();
            let signature = part["thoughtSignature"]
                .as_str()
                .filter(|text| !text.is_empty())
                .map(str::to_owned);
            let input = part["functionCall"]
                .get("args")
                .cloned()
                .filter(|value| !value.is_null())
                .unwrap_or_else(|| json!({}));
            events.push(Event::ToolUseStart {
                id: id.clone(),
                name: name.clone(),
            });
            events.push(Event::ToolUse {
                id,
                name,
                input,
                signature,
            });
        }
    }
}
