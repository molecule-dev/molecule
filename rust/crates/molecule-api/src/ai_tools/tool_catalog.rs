//! Deferred tool catalog: expose a small initial tool set while allowing on-demand schema loading.

use std::{
    collections::{HashMap, HashSet},
    sync::{Arc, Mutex},
};

use serde_json::{Value, json};
use tokio_util::sync::CancellationToken;

use super::types::AiTool;

/// Options for [`create_deferred_tool_catalog`].
#[derive(Clone)]
pub struct DeferredToolCatalogOptions {
    /// Returns the caller's current permission/mode-filtered tools.
    pub available: Arc<dyn Fn() -> Vec<AiTool> + Send + Sync>,
    /// Tool names offered immediately without a discovery call.
    pub initial_names: HashSet<String>,
    /// Previously loaded tool names, in load order (persisted across turns).
    pub loaded_names: Vec<String>,
    /// Optional callback invoked with all loaded names after a successful load.
    pub on_load: Option<Arc<dyn Fn(Vec<String>) + Send + Sync>>,
}

/// Provider-independent deferred tool catalog.
#[derive(Clone)]
pub struct DeferredToolCatalog {
    pub loader: AiTool,
    available: Arc<dyn Fn() -> Vec<AiTool> + Send + Sync>,
    initial_names: Arc<HashSet<String>>,
    loaded: Arc<Mutex<Vec<String>>>,
}

impl DeferredToolCatalog {
    /// Return initial tools, `load_tools`, then requested tools in stable load order.
    pub fn select(&self) -> Vec<AiTool> {
        let tools: Vec<AiTool> = (self.available)()
            .into_iter()
            .filter(|t| t.name != "load_tools")
            .collect();
        let by_name: HashMap<String, AiTool> =
            tools.iter().cloned().map(|t| (t.name.clone(), t)).collect();
        let mut out: Vec<AiTool> = tools
            .into_iter()
            .filter(|t| self.initial_names.contains(&t.name))
            .collect();
        out.push(self.loader.clone());
        let loaded = self
            .loaded
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        for name in loaded.iter() {
            if !self.initial_names.contains(name)
                && let Some(tool) = by_name.get(name)
            {
                out.push(tool.clone());
            }
        }
        out
    }

    /// Snapshot of currently loaded tool names in load order.
    pub fn loaded_names(&self) -> Vec<String> {
        self.loaded
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .clone()
    }
}

fn first_sentence_preview(description: &str) -> String {
    let mut end = description.len();
    let bytes = description.as_bytes();
    for (idx, ch) in description.char_indices() {
        if ch == '\n' {
            end = idx;
            break;
        }
        if matches!(ch, '.' | '!' | '?') {
            let next = idx + ch.len_utf8();
            if next < bytes.len() && bytes[next].is_ascii_whitespace() {
                end = next;
                break;
            }
        }
    }
    description[..end].chars().take(160).collect()
}

/// Offer common tools and let the model load additional tool schemas by exact name.
pub fn create_deferred_tool_catalog(options: DeferredToolCatalogOptions) -> DeferredToolCatalog {
    let mut initial_loaded = Vec::new();
    for name in options.loaded_names {
        if !initial_loaded.contains(&name) {
            initial_loaded.push(name);
        }
    }
    let loaded = Arc::new(Mutex::new(initial_loaded));
    let available = options.available;
    let initial_names = Arc::new(options.initial_names);
    let on_load = options.on_load;

    let desc_available = Arc::clone(&available);
    let desc_initial = Arc::clone(&initial_names);
    let description_fn = Arc::new(move || {
        let deferred: Vec<String> = (desc_available)()
            .into_iter()
            .filter(|tool| tool.name != "load_tools" && !desc_initial.contains(&tool.name))
            .map(|tool| {
                let preview = first_sentence_preview(&tool.current_description());
                format!("{}: {}", tool.name, preview)
            })
            .collect();
        format!(
            "Load additional tools by exact name before calling them. Loading only exposes their schemas; it does not run them. They remain available for later requests. Other tools: {}",
            deferred.join("; ")
        )
    });

    let exec_available = Arc::clone(&available);
    let exec_loaded = Arc::clone(&loaded);
    let exec_on_load = on_load.clone();
    let execute = Arc::new(move |input: Value, _cancel: CancellationToken| {
        let exec_available = Arc::clone(&exec_available);
        let exec_loaded = Arc::clone(&exec_loaded);
        let exec_on_load = exec_on_load.clone();
        Box::pin(async move {
            let names_val = input.as_object().and_then(|obj| obj.get("names"));
            let Some(arr) = names_val.and_then(Value::as_array) else {
                return Ok(json!({
                    "error": "names must be a nonempty array of exact tool names. Nothing was loaded."
                }));
            };
            if arr.is_empty() || arr.iter().any(|item| !item.is_string()) {
                return Ok(json!({
                    "error": "names must be a nonempty array of exact tool names. Nothing was loaded."
                }));
            }
            let names: Vec<String> = arr
                .iter()
                .filter_map(Value::as_str)
                .map(ToOwned::to_owned)
                .collect();
            let permitted: HashSet<String> = (exec_available)()
                .into_iter()
                .filter(|t| t.name != "load_tools")
                .map(|t| t.name)
                .collect();
            let refused: Vec<String> = names
                .iter()
                .filter(|n| !permitted.contains(n.as_str()))
                .cloned()
                .collect();
            if !refused.is_empty() {
                return Ok(json!({
                    "error": format!(
                        "Tools unavailable in the current mode: {}. Nothing was loaded.",
                        refused.join(", ")
                    )
                }));
            }
            let snapshot = {
                let mut guard = exec_loaded
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner());
                for name in &names {
                    if !guard.contains(name) {
                        guard.push(name.clone());
                    }
                }
                guard.clone()
            };
            if let Some(cb) = exec_on_load {
                cb(snapshot);
            }
            let mut distinct = Vec::new();
            for name in names {
                if !distinct.contains(&name) {
                    distinct.push(name);
                }
            }
            Ok(json!({
                "loaded": distinct,
                "message": "Schemas loaded. Call these tools with their declared arguments."
            }))
        }) as super::types::BoxFuture<'static, Result<Value, String>>
    });

    let initial_description = description_fn();
    let loader = AiTool {
        name: "load_tools".to_owned(),
        description: initial_description,
        parameters: json!({
            "type": "object",
            "properties": {
                "names": {
                    "type": "array",
                    "items": { "type": "string" },
                    "minItems": 1,
                    "description": "Exact tool names to load together, for example [\"git_push\", \"git_pull\"]."
                }
            },
            "required": ["names"]
        }),
        execute,
        dynamic_description: Some(description_fn),
    };

    DeferredToolCatalog {
        loader,
        available,
        initial_names,
        loaded,
    }
}
