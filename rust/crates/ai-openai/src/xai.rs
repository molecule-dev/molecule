use std::time::Duration;

use molecule_api::ai::{AiProvider, Chat, ChatStream};
use molecule_api::http::HttpError;

use crate::{OpenAi, Options, Vendor};

/// xAI transport configuration. The official host enables Responses for server tools.
pub struct XaiOptions {
    pub base_url: String,
    pub model: String,
    pub max_tokens: u32,
    pub timeout: Duration,
}

impl Default for XaiOptions {
    fn default() -> Self {
        Self {
            base_url: "https://api.x.ai".to_owned(),
            model: "grok-4.7".to_owned(),
            max_tokens: 4_096,
            timeout: Duration::from_secs(300),
        }
    }
}

/// xAI Grok Chat Completions and Responses provider.
pub struct Xai(OpenAi);

impl Xai {
    pub fn new(key: Option<&str>, options: XaiOptions) -> Result<Self, HttpError> {
        let options = Options {
            base_url: options.base_url,
            model: options.model,
            max_tokens: options.max_tokens,
            timeout: options.timeout,
            api: None,
            native_quota_semantics: Some(false),
        };
        Ok(Self(OpenAi::for_vendor(key, options, Vendor::Xai)?))
    }

    /// Resolve the xAI API key and an optional compatible endpoint.
    pub fn from_env() -> Result<Self, HttpError> {
        let key = std::env::var("XAI_API_KEY").ok();
        let mut options = XaiOptions::default();
        if let Ok(url) = std::env::var("XAI_BASE_URL") {
            options.base_url = url;
        }
        Self::new(key.as_deref(), options)
    }
}

impl AiProvider for Xai {
    fn name(&self) -> &str {
        "xai"
    }

    fn chat(&self, params: Chat) -> ChatStream<'_> {
        self.0.chat(params)
    }
}

#[cfg(test)]
mod tests {
    use molecule_api::ai::{Content, Event, Message, Role, ServerTool};
    use serde_json::{Map, json};

    use super::*;
    use crate::{Api, request, wire};

    #[test]
    fn xai_uses_native_responses_for_server_tools_and_reports_search_usage() {
        let provider = Xai::new(Some("rust-xai-fixture"), XaiOptions::default()).unwrap();
        let mut chat = Chat {
            messages: vec![Message {
                role: Role::User,
                content: Content::Text("rust-fixture".to_owned()),
                reasoning: None,
            }],
            end_user_id: Some("rust-user".to_owned()),
            system: Some("rust-system".to_owned()),
            ..Chat::default()
        };
        assert_eq!(provider.0.api_for(&chat), Api::ChatCompletions);
        chat.server_tools.push(ServerTool {
            kind: "web_search".to_owned(),
            name: "rust-search".to_owned(),
            options: Map::new(),
        });
        assert_eq!(provider.0.api_for(&chat), Api::Responses);
        let custom = Xai::new(
            None,
            XaiOptions {
                base_url: "http://127.0.0.1:1".to_owned(),
                ..XaiOptions::default()
            },
        )
        .unwrap();
        assert_eq!(custom.0.api_for(&chat), Api::ChatCompletions);

        let body = request::body(&mut chat, "rust-xai", 64, Api::Responses, Vendor::Xai);
        assert_eq!(body["user"], "rust-user");
        assert_eq!(body["instructions"], "rust-system");
        assert_eq!(body["input"][0]["role"], "user");
        assert_eq!(body["store"], false);
        assert_eq!(body["tools"], json!([{"type":"web_search"}]));
        assert!(body.get("include").is_none());

        let mut state = wire::State::new(
            "rust-xai".to_owned(),
            "rust-request".to_owned(),
            Some("rust-user".to_owned()),
            "https://api.x.ai/v1/responses".to_owned(),
            Vendor::Xai,
        );
        let events = state.handle(Api::Responses, json!({"type":"response.output_item.added","item":{"id":"rust-search","type":"web_search_call"}})).unwrap();
        assert!(
            matches!(&events[0], Event::Usage { usage } if usage.web_search_requests == Some(1))
        );
        state.handle(Api::Responses, json!({"type":"response.output_item.done","item":{"type":"reasoning","encrypted_content":"rust-private"}})).unwrap();
        let events = state.handle(Api::Responses, json!({"type":"response.output_item.done","item":{"type":"function_call","call_id":"rust-call","name":"rust_tool","arguments":"{}"}})).unwrap();
        assert!(
            matches!(&events[0], Event::ToolUse{signature:Some(signature), ..} if signature.starts_with("xai-responses-items:v1:"))
        );
        state.handle(Api::Responses, json!({"type":"response.completed","response":{"id":"rust-response","model":"rust-xai","user":"rust-user","usage":{"input_tokens":20,"output_tokens":9,"input_tokens_details":{"cached_tokens":5},"output_tokens_details":{"reasoning_tokens":3},"server_side_tool_usage_details":{"web_search_calls":2},"num_server_side_tools_used":10}}})).unwrap();
        let events = state.complete(Api::Responses, true).unwrap();
        assert!(
            matches!(&events[0], Event::Done{usage, ..} if usage.input_tokens == 15 && usage.output_tokens == 9 && usage.web_search_requests == Some(2))
        );
    }
}
