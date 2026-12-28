//! Catalog model aliases and provider access metadata for the Pi agent runtime.

use std::collections::BTreeMap;

/// How the sandbox reaches one Pi model provider: the environment variable Pi
/// reads its key from, and the API host the egress allowlist must open.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PiProviderAccess {
    pub key_env: String,
    pub host: String,
}

impl PiProviderAccess {
    pub fn new(key_env: impl Into<String>, host: impl Into<String>) -> Self {
        Self {
            key_env: key_env.into(),
            host: host.into(),
        }
    }
}

/// A model resolved to what the Pi CLI needs.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ResolvedPiModel {
    pub provider: String,
    pub model: String,
    pub qualified: String,
    pub access: PiProviderAccess,
}

/// Built-in Pi providers: `(provider_name, key_env, api_host)`.
pub const PI_PROVIDERS: [(&str, &str, &str); 8] = [
    ("anthropic", "ANTHROPIC_API_KEY", "api.anthropic.com"),
    ("openai", "OPENAI_API_KEY", "api.openai.com"),
    (
        "google",
        "GEMINI_API_KEY",
        "generativelanguage.googleapis.com",
    ),
    ("xai", "XAI_API_KEY", "api.x.ai"),
    ("deepseek", "DEEPSEEK_API_KEY", "api.deepseek.com"),
    ("moonshotai", "MOONSHOT_API_KEY", "api.moonshot.ai"),
    ("minimax", "MINIMAX_API_KEY", "api.minimax.io"),
    ("openrouter", "OPENROUTER_API_KEY", "openrouter.ai"),
];

/// Built-in Molecule catalog model id to Pi `provider/id` map.
pub const DEFAULT_MODEL_MAP: [(&str, &str); 58] = [
    ("claude-fable-5-2", "anthropic/claude-fable-5-2"),
    ("claude-fable-5-1", "anthropic/claude-fable-5-1"),
    ("claude-fable-5", "anthropic/claude-fable-5"),
    ("claude-opus-5-5", "anthropic/claude-opus-5-5"),
    ("claude-opus-5", "anthropic/claude-opus-5"),
    ("claude-opus-4-8", "anthropic/claude-opus-4-8"),
    ("claude-sonnet-5-5", "anthropic/claude-sonnet-5-5"),
    ("claude-sonnet-5", "anthropic/claude-sonnet-5"),
    ("claude-opus-4-7", "anthropic/claude-opus-4-7"),
    ("claude-opus-4-6", "anthropic/claude-opus-4-6"),
    ("claude-sonnet-4-6", "anthropic/claude-sonnet-4-6"),
    ("claude-haiku-5-5", "anthropic/claude-haiku-5-5"),
    (
        "claude-haiku-4-5-20251001",
        "anthropic/claude-haiku-4-5-20251001",
    ),
    ("claude-sonnet-5-6", "anthropic/claude-sonnet-5-6"),
    ("claude-opus-5-6", "anthropic/claude-opus-5-6"),
    ("gpt-6-astra", "openai/gpt-6-astra"),
    ("gpt-6.1-sol", "openai/gpt-6.1-sol"),
    ("gpt-6.1-terra", "openai/gpt-6.1-terra"),
    ("gpt-6.3-astra", "openai/gpt-6.3-astra"),
    (
        "gpt-6.3-astra-healthcare",
        "openai/gpt-6.3-astra-healthcare",
    ),
    ("gpt-6.2-sol", "openai/gpt-6.2-sol"),
    ("gpt-6.2-astra", "openai/gpt-6.2-astra"),
    ("gpt-6-sol", "openai/gpt-6-sol"),
    ("gpt-6-luna", "openai/gpt-6-luna"),
    ("gpt-5.6-sol", "openai/gpt-5.6-sol"),
    ("gpt-5.6-terra", "openai/gpt-5.6-terra"),
    ("gpt-5.6-luna", "openai/gpt-5.6-luna"),
    ("gpt-5.5", "openai/gpt-5.5"),
    ("gpt-5.4", "openai/gpt-5.4"),
    ("gpt-5.4-mini", "openai/gpt-5.4-mini"),
    ("gemini-helium", "google/gemini-helium"),
    ("gemini-4-hydrogen", "google/gemini-4-hydrogen"),
    ("gemini-4-carbon", "google/gemini-4-carbon"),
    ("gemini-4-argon", "google/gemini-4-argon"),
    ("gemini-4-neon", "google/gemini-4-neon"),
    ("gemini-3.8-flash", "google/gemini-3.8-flash"),
    ("gemini-3.7-flash", "google/gemini-3.7-flash"),
    ("gemini-3.6-flash", "google/gemini-3.6-flash"),
    ("gemini-3.5-flash", "google/gemini-3.5-flash"),
    ("gemini-3.1-pro-preview", "google/gemini-3.1-pro-preview"),
    ("grok-4.7", "xai/grok-4.7"),
    ("grok-4.6", "xai/grok-4.6"),
    ("grok-4.5", "xai/grok-4.5"),
    ("grok-4.3", "xai/grok-4.3"),
    ("deepseek-v4-pro", "deepseek/deepseek-v4-pro"),
    ("deepseek-flash", "deepseek/deepseek-flash"),
    ("deepseek-v4-flash", "deepseek/deepseek-v4-flash"),
    (
        "deepseek-v4-flash-vision-exp",
        "deepseek/deepseek-v4-flash-vision-exp",
    ),
    ("kimi-k3", "moonshotai/kimi-k3"),
    (
        "kimi-k3.1-pro-highspeed",
        "moonshotai/kimi-k3.1-pro-highspeed",
    ),
    ("kimi-k3.1-pro", "moonshotai/kimi-k3.1-pro"),
    ("kimi-k3.2-flash", "moonshotai/kimi-k3.2-flash"),
    ("kimi-k2.7-code", "moonshotai/kimi-k2.7-code"),
    ("kimi-k2.6", "moonshotai/kimi-k2.6"),
    ("minimax-m3", "minimax/MiniMax-M3"),
    ("minimax-m3.1-flash", "minimax/MiniMax-M3.1-Flash"),
    ("minimax-m4", "minimax/MiniMax-M4"),
    ("minimax-m2.7", "minimax/MiniMax-M2.7"),
];

pub fn default_providers() -> BTreeMap<String, PiProviderAccess> {
    PI_PROVIDERS
        .into_iter()
        .map(|(provider, key_env, host)| {
            (provider.to_owned(), PiProviderAccess::new(key_env, host))
        })
        .collect()
}

pub fn default_model_map() -> BTreeMap<String, String> {
    DEFAULT_MODEL_MAP
        .into_iter()
        .map(|(alias, qualified)| (alias.to_owned(), qualified.to_owned()))
        .collect()
}

pub(crate) fn catalog_model(name: &str) -> Option<&'static str> {
    DEFAULT_MODEL_MAP
        .iter()
        .find_map(|(alias, qualified)| (*alias == name).then_some(*qualified))
}

pub(crate) fn builtin_provider_access(provider: &str) -> Option<(&'static str, &'static str)> {
    PI_PROVIDERS
        .iter()
        .find_map(|(name, key_env, host)| (*name == provider).then_some((*key_env, *host)))
}

/// Resolve a catalog id or a fully qualified Pi `provider/id` against the given maps.
pub fn resolve_pi_model(
    id: &str,
    model_map: &BTreeMap<String, String>,
    providers: &BTreeMap<String, PiProviderAccess>,
) -> Result<ResolvedPiModel, String> {
    let qualified = model_map.get(id).map(String::as_str).unwrap_or(id);
    let Some((provider, model)) = qualified.split_once('/') else {
        return Err(format!(
            "Model \"{id}\" has no Pi mapping. Pass a fully qualified Pi id (\"provider/id\") or add it to the runtime's modelMap — a bare id would be fuzzy-matched by Pi and could select a different model."
        ));
    };
    if provider.is_empty() || model.is_empty() {
        return Err(format!(
            "Model \"{id}\" has no Pi mapping. Pass a fully qualified Pi id (\"provider/id\") or add it to the runtime's modelMap — a bare id would be fuzzy-matched by Pi and could select a different model."
        ));
    }
    let Some(access) = providers.get(provider) else {
        return Err(format!(
            "Pi provider \"{provider}\" (model \"{qualified}\") is not configured: add it to the runtime's providers with its key env var and API host."
        ));
    };
    Ok(ResolvedPiModel {
        provider: provider.to_owned(),
        model: model.to_owned(),
        qualified: qualified.to_owned(),
        access: access.clone(),
    })
}
