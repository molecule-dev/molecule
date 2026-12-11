//! Logical commands and ordered log boundaries for launchers that execute opaque wrappers.

use std::{
    io::{Read, Write},
    sync::LazyLock,
};

use base64::{Engine as _, engine::general_purpose::STANDARD as BASE64_STANDARD};
use flate2::{Compression, read::GzDecoder, write::GzEncoder};
use regex_lite::Regex;
use serde::{Deserialize, Serialize};
use uuid::Uuid;

const HEADER: &str = "# mol-command-plan-v1 ";
const TRUNCATED: &str = "__MOL_COMMAND_LOG_TRUNCATED__";
const MAX_HEADER_BYTES: usize = 1024 * 1024;
const MAX_GUNZIP_BYTES: u64 = 1024 * 1024;

static PLAN_ID_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[a-f0-9-]{36}$").expect("valid uuid regex"));

/// One sequential command with unique start/end boundary markers.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CommandPlanStep {
    pub id: String,
    pub command: String,
    pub start_marker: String,
    pub end_marker: String,
}

/// Ordered commands for an opaque wrapper launcher.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CommandPlan {
    pub id: String,
    pub steps: Vec<CommandPlanStep>,
}

/// Input specification for one step in [`create_command_plan`].
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct CommandPlanStepInput {
    pub id: String,
    pub command: String,
}

/// Active step and output extracted by [`command_step_view`].
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct CommandStepView {
    pub command: String,
    pub output: String,
    pub complete: bool,
    pub step_key: Option<String>,
}

/// Give already-prepared logical commands unique log boundaries.
pub fn create_command_plan(steps: &[CommandPlanStepInput]) -> CommandPlan {
    let id = Uuid::new_v4().to_string();
    let built = steps
        .iter()
        .enumerate()
        .map(|(index, step)| CommandPlanStep {
            id: step.id.clone(),
            command: step.command.clone(),
            start_marker: format!("__MOL_COMMAND_STEP_{id}_{index}_START__"),
            end_marker: format!("__MOL_COMMAND_STEP_{id}_{index}_END__"),
        })
        .collect();
    CommandPlan { id, steps: built }
}

/// Attach a gzip+base64 passive metadata comment header to a wrapper shell command.
pub fn command_with_plan(command: &str, plan: &CommandPlan) -> String {
    let raw = serde_json::to_vec(plan).unwrap_or_default();
    let mut encoder = GzEncoder::new(Vec::new(), Compression::default());
    let _ = encoder.write_all(&raw);
    let compressed = encoder.finish().unwrap_or_default();
    let encoded = BASE64_STANDARD.encode(&compressed);
    format!("{HEADER}{encoded}\n{command}")
}

/// Parse the passive command-plan metadata header, or return `None` for ordinary commands.
pub fn command_plan(command: &str) -> Option<CommandPlan> {
    let header = command.split('\n').find(|line| line.starts_with(HEADER))?;
    if header.len() > MAX_HEADER_BYTES {
        return None;
    }
    let compressed = BASE64_STANDARD.decode(header[HEADER.len()..].trim()).ok()?;
    let decoder = GzDecoder::new(compressed.as_slice());
    let mut limited = decoder.take(MAX_GUNZIP_BYTES + 1);
    let mut inflated = Vec::new();
    limited.read_to_end(&mut inflated).ok()?;
    if inflated.len() as u64 > MAX_GUNZIP_BYTES {
        return None;
    }
    let plan: CommandPlan = serde_json::from_slice(&inflated).ok()?;
    if !PLAN_ID_RE.is_match(&plan.id) || plan.steps.is_empty() {
        return None;
    }
    for (index, step) in plan.steps.iter().enumerate() {
        let expected_start = format!("__MOL_COMMAND_STEP_{}_{index}_START__", plan.id);
        let expected_end = format!("__MOL_COMMAND_STEP_{}_{index}_END__", plan.id);
        if step.start_marker != expected_start || step.end_marker != expected_end {
            return None;
        }
    }
    Some(plan)
}

/// Return planned logical commands joined by `;\n`, or the direct command unchanged.
pub fn logical_command_text(command: &str) -> String {
    match command_plan(command) {
        Some(plan) => plan
            .steps
            .iter()
            .map(|step| step.command.as_str())
            .collect::<Vec<_>>()
            .join(";\n"),
        None => command.to_owned(),
    }
}

/// Select only the active step owning the latest log boundary.
pub fn command_step_view(command: &str, output: &str) -> CommandStepView {
    let Some(plan) = command_plan(command) else {
        return CommandStepView {
            command: command.to_owned(),
            output: output.to_owned(),
            complete: true,
            step_key: None,
        };
    };
    let mut at: Option<usize> = None;
    let mut selected: Option<&CommandPlanStep> = None;
    let mut offset = 0usize;
    for line in output.split('\n') {
        for step in &plan.steps {
            if line == step.start_marker || line == step.end_marker {
                at = Some(offset + line.len() + 1);
                selected = if line == step.start_marker {
                    Some(step)
                } else {
                    None
                };
            }
        }
        offset += line.len() + 1;
    }
    let text = match (selected, at) {
        (Some(_), Some(pos)) if pos <= output.len() => &output[pos..],
        _ => "",
    };
    let complete = !text.starts_with(TRUNCATED);
    let cleaned = text.replacen(&format!("{TRUNCATED}\n"), "", 1);
    CommandStepView {
        step_key: selected.map(|s| s.start_marker.clone()),
        command: selected.map(|s| s.command.clone()).unwrap_or_default(),
        output: cleaned,
        complete,
    }
}

/// AWK program for a bounded log read retaining only the active step boundary and trailing text.
pub fn command_plan_log_read(plan: &CommandPlan, limit: usize) -> String {
    let mut marks = Vec::with_capacity(plan.steps.len() * 2);
    for step in &plan.steps {
        marks.push(format!("marks[\"{}\"]=1", step.start_marker));
        marks.push(format!("marks[\"{}\"]=1", step.end_marker));
    }
    format!(
        "BEGIN {{ {} }}\n$0 in marks {{ marker=$0; text=\"\"; cut=0; next }}\n{{ text=text $0 \"\\n\"; if(length(text)>{limit}) {{ text=substr(text,length(text)-{limit}+1); cut=1 }} }}\nEND {{ if(marker!=\"\") {{ print marker; if(cut) print \"{TRUNCATED}\"; printf \"%s\",text }} }}",
        marks.join("; ")
    )
}
