use molecule_api::agent_run::{Error, Usage};
use serde::Deserialize;
use serde_json::Value;

#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct RunSummary {
    pub saw_session_header: bool,
    pub settled: bool,
    pub failed: bool,
    pub attempted_tools: bool,
    pub last_stop_reason: Option<String>,
    pub last_error_message: Option<String>,
    pub last_text: String,
    pub answered_by: Vec<String>,
    pub retry_failure: Option<String>,
    pub usage: Option<Usage>,
    pub lines: Vec<String>,
    pub unparsed: usize,
}

/// Split a JSONL stream into records on LF only, stripping one optional
/// preceding CR and dropping blank records while keeping U+2028/U+2029 inside records.
pub fn split_jsonl_records(text: &str) -> Vec<&str> {
    text.split('\n')
        .map(|raw| raw.strip_suffix('\r').unwrap_or(raw))
        .filter(|record| !record.trim().is_empty())
        .collect()
}

pub fn summarize_events(stdout: &[u8]) -> Result<RunSummary, Error> {
    let stdout = std::str::from_utf8(stdout).map_err(|_| Error::RuntimeUnavailable)?;
    Ok(summarize_pi_events(stdout))
}

/// Condense a `pi --mode json` stdout stream into a structured summary.
pub fn summarize_pi_events(stdout: &str) -> RunSummary {
    let mut summary = RunSummary::default();
    let mut retry_failed = false;
    for (index, record) in split_jsonl_records(stdout).into_iter().enumerate() {
        let Ok(event) = serde_json::from_str::<Value>(record) else {
            summary.unparsed += 1;
            continue;
        };
        if !event.is_object() {
            continue;
        }
        match event["type"].as_str() {
            Some("session") if index == 0 => summary.saw_session_header = true,
            Some("agent_settled") => summary.settled = true,
            Some("message_end") => {
                let message = &event["message"];
                if message["role"] != "assistant" {
                    continue;
                }
                add(&mut summary.usage, &message["usage"]);
                let stop_reason = message["stopReason"].as_str().map(str::to_owned);
                let error_message = message["errorMessage"].as_str().map(str::to_owned);
                summary.last_stop_reason = stop_reason.clone();
                summary.last_error_message = error_message.clone();
                summary.failed = matches!(
                    stop_reason.as_deref(),
                    Some("error" | "aborted" | "toolUse")
                );
                summary.attempted_tools |= stop_reason.as_deref() == Some("toolUse");
                summary.last_text = message["content"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter(|part| part["type"] == "text")
                    .filter_map(|part| part["text"].as_str())
                    .collect::<Vec<_>>()
                    .join("\n\n");
                if let (Some(provider), Some(model)) =
                    (message["provider"].as_str(), message["model"].as_str())
                    && !provider.is_empty()
                    && !model.is_empty()
                {
                    let answered = format!("{provider}/{model}");
                    if !summary.answered_by.contains(&answered) {
                        summary.answered_by.push(answered);
                    }
                }
                if let Some(reason @ ("error" | "aborted")) = stop_reason.as_deref() {
                    summary.lines.push(format!(
                        "[pi] assistant {reason}: {}",
                        error_message.as_deref().unwrap_or("")
                    ));
                }
            }
            Some("tool_execution_start") => {
                summary.attempted_tools = true;
                let args = &event["args"];
                let detail = args["command"]
                    .as_str()
                    .or_else(|| args["path"].as_str())
                    .unwrap_or("");
                let tool_name = js_string(event.get("toolName"));
                let line = format!("[pi] {tool_name} {detail}");
                summary.lines.push(truncate_chars(line.trim_end(), 300));
            }
            Some("tool_execution_end") => {
                if event["isError"].as_bool() == Some(true) {
                    let tool_name = js_string(event.get("toolName"));
                    summary.lines.push(format!("[pi] {tool_name} failed"));
                }
            }
            Some("compaction_end") => {
                add(&mut summary.usage, &event["result"]["usage"]);
                let reason = js_string(event.get("reason"));
                summary
                    .lines
                    .push(format!("[pi] context compacted ({reason})"));
            }
            Some("auto_retry_start") => {
                let attempt = js_string(event.get("attempt"));
                let max_attempts = js_string(event.get("maxAttempts"));
                let error_message = match event.get("errorMessage") {
                    Some(Value::Null) | None => String::new(),
                    other => js_string(other),
                };
                summary.lines.push(format!(
                    "[pi] retry {attempt}/{max_attempts}: {error_message}"
                ));
            }
            Some("auto_retry_end") => {
                if event["success"].as_bool() == Some(false) {
                    let final_error = match event.get("finalError") {
                        Some(Value::Null) | None => "retries exhausted".to_owned(),
                        other => js_string(other),
                    };
                    summary
                        .lines
                        .push(format!("[pi] retries exhausted: {final_error}"));
                    summary.retry_failure = Some(final_error);
                    retry_failed = true;
                } else {
                    summary.retry_failure = None;
                    retry_failed = false;
                }
            }
            _ => {}
        }
    }
    summary.failed |= retry_failed;
    summary
}

fn js_string(value: Option<&Value>) -> String {
    match value {
        None => "undefined".to_owned(),
        Some(Value::Null) => "null".to_owned(),
        Some(Value::String(text)) => text.clone(),
        Some(other) => other.to_string(),
    }
}

fn truncate_chars(text: &str, max_chars: usize) -> String {
    text.chars().take(max_chars).collect()
}

#[derive(Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
struct PiUsage {
    input: Option<u64>,
    output: Option<u64>,
    cache_read: Option<u64>,
    cache_write: Option<u64>,
}

fn add(usage: &mut Option<Usage>, value: &Value) {
    if !value.is_object() {
        return;
    }
    let Ok(delta) = PiUsage::deserialize(value) else {
        return;
    };
    let total = usage.get_or_insert_with(Usage::default);
    total.input_tokens = total.input_tokens.saturating_add(delta.input.unwrap_or(0));
    total.output_tokens = total
        .output_tokens
        .saturating_add(delta.output.unwrap_or(0));
    total.cache_read_tokens = Some(
        total
            .cache_read_tokens
            .unwrap_or(0)
            .saturating_add(delta.cache_read.unwrap_or(0)),
    );
    total.cache_creation_tokens = Some(
        total
            .cache_creation_tokens
            .unwrap_or(0)
            .saturating_add(delta.cache_write.unwrap_or(0)),
    );
}
