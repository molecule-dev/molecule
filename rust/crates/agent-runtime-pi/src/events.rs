use molecule_api::agent_run::{Error, Usage};
use serde::Deserialize;
use serde_json::Value;

#[derive(Default)]
pub struct RunSummary {
    pub saw_session_header: bool,
    pub settled: bool,
    pub failed: bool,
    pub attempted_tools: bool,
    pub last_text: String,
    pub answered_by: Vec<String>,
    pub usage: Option<Usage>,
    pub unparsed: usize,
}

pub fn summarize_events(stdout: &[u8]) -> Result<RunSummary, Error> {
    let stdout = std::str::from_utf8(stdout).map_err(|_| Error::RuntimeUnavailable)?;
    let mut summary = RunSummary::default();
    let mut retry_failed = false;
    for (line, record) in stdout
        .split('\n')
        .map(str::trim)
        .filter(|line| !line.is_empty())
        .enumerate()
    {
        let Ok(event) = serde_json::from_str::<Value>(record) else {
            summary.unparsed += 1;
            continue;
        };
        match event["type"].as_str() {
            Some("session") if line == 0 => summary.saw_session_header = true,
            Some("agent_settled") => summary.settled = true,
            Some("tool_execution_start") => summary.attempted_tools = true,
            Some("auto_retry_end") => retry_failed = event["success"].as_bool() == Some(false),
            Some("compaction_end") => add(&mut summary.usage, &event["result"]["usage"]),
            Some("message_end") => {
                let message = &event["message"];
                if message["role"] != "assistant" {
                    continue;
                }
                add(&mut summary.usage, &message["usage"]);
                summary.failed = matches!(
                    message["stopReason"].as_str(),
                    Some("error" | "aborted" | "toolUse")
                );
                summary.attempted_tools |= message["stopReason"] == "toolUse";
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
                {
                    let answered = format!("{provider}/{model}");
                    if !summary.answered_by.contains(&answered) {
                        summary.answered_by.push(answered);
                    }
                }
            }
            _ => {}
        }
    }
    summary.failed |= retry_failed;
    Ok(summary)
}

#[derive(Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
struct PiUsage {
    input: u64,
    output: u64,
    cache_read: u64,
    cache_write: u64,
}

fn add(usage: &mut Option<Usage>, value: &Value) {
    let Ok(delta) = PiUsage::deserialize(value) else {
        return;
    };
    let total = usage.get_or_insert_with(Usage::default);
    total.input_tokens = total.input_tokens.saturating_add(delta.input);
    total.output_tokens = total.output_tokens.saturating_add(delta.output);
    total.cache_read_tokens = Some(
        total
            .cache_read_tokens
            .unwrap_or(0)
            .saturating_add(delta.cache_read),
    );
    total.cache_creation_tokens = Some(
        total
            .cache_creation_tokens
            .unwrap_or(0)
            .saturating_add(delta.cache_write),
    );
}
