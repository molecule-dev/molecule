//! Detect standalone Playwright scripts that launch a browser and never close it.

use std::sync::LazyLock;

use fancy_regex::Regex as FancyRegex;
use regex_lite::Regex;
use serde::{Deserialize, Serialize};

use super::source_code::code_with_module_specifiers;

/// A browser launch bound to a variable, proven to have no cleanup path.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
pub struct BrowserProbeLeak {
    pub variable: String,
}

/// A foreground command that directly executes a leaking browser probe script.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
pub struct ForegroundBrowserProbe {
    pub variable: String,
    pub script: String,
}

const SAFE_BROWSER_METHOD: &str = concat!(
    "(?:newPage|newContext|version|isConnected|contexts|browserType|on|once|off|addListener|",
    "removeListener|removeAllListeners|eventNames|listenerCount|rawListeners|setMaxListeners|",
    "getMaxListeners|prependListener|prependOnceListener|startTracing|stopTracing)"
);

const PLAYWRIGHT_PACKAGE: &str = r"(?:playwright-core|playwright|@playwright/test)";

static LAUNCH_RE: LazyLock<FancyRegex> = LazyLock::new(|| {
    FancyRegex::new(
        r"(?<![\w$.])(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=\n]+)?=\s*await\s+(?:([A-Za-z_$][\w$]*)\s*\.\s*)?(chromium|firefox|webkit)\s*\.\s*launch\s*\(",
    )
    .expect("valid browser launch pattern")
});

static EXPLICIT_EXIT_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"\bprocess\s*\.\s*exit\s*\(").unwrap());

static THROW_RE: LazyLock<FancyRegex> =
    LazyLock::new(|| FancyRegex::new(r"(?<![\w$.])throw\b").unwrap());

static INDIRECT_CODE_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"\b(?:eval|new\s+Function)\s*\(|\bimport\s*\(").unwrap());

static PERSISTENT_INTENT_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"\bsetInterval\s*\(|\bwhile\s*\(\s*true\s*\)|\bfor\s*\(\s*;\s*;\s*\)|\bprocess\s*\.\s*(?:on|once)\s*\(|\.\s*(?:connectOverCDP|launchServer|launchPersistentContext|connect)\s*\(|\.\s*listen\s*\(").unwrap()
});

static DISPOSAL_SCOPE_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"\b(?:await\s+)?using\s+[A-Za-z_$][\w$]*\s*=").unwrap());

static ANY_CLEANUP_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"\.\s*(?:close|disconnect|dispose)\s*\(|[A-Za-z_$][\w$]*\s*\[\s*['"](?:close|disconnect|dispose)['"]\s*\]"#).unwrap()
});

static CLEANUP_HINT_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)cleanup|teardown|close|dispose|shutdown|quit").unwrap());

static IMPORT_FROM_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r#"\bimport\s+([^;]*?)\s+from\s*['"]([^'"]+)['"]"#).unwrap());

static REQUIRE_CALL_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r#"\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)"#).unwrap());

static NAMED_PW_IMPORT_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(&format!(
        r#"\bimport\s*\{{([^}}]*)\}}\s*from\s*['"]{PLAYWRIGHT_PACKAGE}['"]"#
    ))
    .unwrap()
});

static NAMED_PW_REQUIRE_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(&format!(
        r#"\b(?:const|let|var)\s*\{{([^}}]*)\}}\s*=\s*require\s*\(\s*['"]{PLAYWRIGHT_PACKAGE}['"]\s*\)"#
    ))
    .unwrap()
});

static NS_PW_IMPORT_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(&format!(
        r#"\bimport\s+(?:\*\s+as\s+)?([A-Za-z_$][\w$]*)\s+from\s*['"]{PLAYWRIGHT_PACKAGE}['"]"#
    ))
    .unwrap()
});

static NS_PW_REQUIRE_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(&format!(
        r#"\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*require\s*\(\s*['"]{PLAYWRIGHT_PACKAGE}['"]\s*\)"#
    ))
    .unwrap()
});

fn brace_depth_at(code: &str, at: usize) -> usize {
    let mut depth = 0usize;
    for byte in code.as_bytes().iter().take(at) {
        if *byte == b'{' {
            depth += 1;
        } else if *byte == b'}' {
            depth = depth.saturating_sub(1);
        }
    }
    depth
}

fn top_level_throw(code: &str) -> bool {
    for m in THROW_RE.find_iter(code).flatten() {
        if brace_depth_at(code, m.start()) == 0 {
            return true;
        }
    }
    false
}

fn starts_line(code: &str, at: usize) -> bool {
    let bytes = code.as_bytes();
    let mut i = at;
    while i > 0 {
        i -= 1;
        let b = bytes[i];
        if b == b'\n' {
            return true;
        }
        if !b.is_ascii_whitespace() {
            return false;
        }
    }
    true
}

fn escape_regex(text: &str) -> String {
    let mut out = String::with_capacity(text.len() * 2);
    for ch in text.chars() {
        if matches!(
            ch,
            '.' | '*' | '+' | '?' | '^' | '$' | '{' | '}' | '(' | ')' | '|' | '[' | ']' | '\\'
        ) {
            out.push('\\');
        }
        out.push(ch);
    }
    out
}

fn locally_declared(code: &str, name: &str) -> bool {
    let pat = format!(
        r"\b(?:const|let|var|function|class)\s+{}(?![\w$])",
        escape_regex(name)
    );
    FancyRegex::new(&pat)
        .ok()
        .and_then(|re| re.is_match(code).ok())
        .unwrap_or(false)
}

fn named_playwright_binding(code: &str, name: &str) -> bool {
    for caps in NAMED_PW_IMPORT_RE.captures_iter(code) {
        if caps[1].split(',').any(|part| part.trim() == name) {
            return true;
        }
    }
    for caps in NAMED_PW_REQUIRE_RE.captures_iter(code) {
        if caps[1].split(',').any(|part| part.trim() == name) {
            return true;
        }
    }
    false
}

fn namespace_playwright_binding(code: &str, name: &str) -> bool {
    for caps in NS_PW_IMPORT_RE.captures_iter(code) {
        if &caps[1] == name {
            return true;
        }
    }
    for caps in NS_PW_REQUIRE_RE.captures_iter(code) {
        if &caps[1] == name {
            return true;
        }
    }
    false
}

fn playwright_engine(code: &str, qualifier: Option<&str>, engine: &str) -> bool {
    match qualifier {
        None => !locally_declared(code, engine) && named_playwright_binding(code, engine),
        Some(q) => {
            !locally_declared(code, q)
                && (named_playwright_binding(code, q) || namespace_playwright_binding(code, q))
        }
    }
}

fn imports_cleanup_helper(code: &str) -> bool {
    for caps in IMPORT_FROM_RE.captures_iter(code) {
        if CLEANUP_HINT_RE.is_match(&caps[1]) || CLEANUP_HINT_RE.is_match(&caps[2]) {
            return true;
        }
    }
    for caps in REQUIRE_CALL_RE.captures_iter(code) {
        if CLEANUP_HINT_RE.is_match(&caps[1]) {
            return true;
        }
    }
    false
}

/// Detect a top-level Playwright browser launch proven to have no cleanup path.
pub fn standalone_browser_leak(source: &str) -> Option<BrowserProbeLeak> {
    if source.trim().is_empty() {
        return None;
    }
    let code = code_with_module_specifiers(source);
    if EXPLICIT_EXIT_RE.is_match(&code)
        || top_level_throw(&code)
        || INDIRECT_CODE_RE.is_match(&code)
        || PERSISTENT_INTENT_RE.is_match(&code)
        || DISPOSAL_SCOPE_RE.is_match(&code)
        || ANY_CLEANUP_RE.is_match(&code)
        || imports_cleanup_helper(&code)
    {
        return None;
    }
    for caps in LAUNCH_RE.captures_iter(&code).flatten() {
        let Some(full) = caps.get(0) else { continue };
        let Some(var_match) = caps.get(1) else {
            continue;
        };
        let variable = var_match.as_str();
        if variable.is_empty() {
            continue;
        }
        let qualifier = caps.get(2).map(|m| m.as_str());
        let Some(engine) = caps.get(3).map(|m| m.as_str()) else {
            continue;
        };
        if brace_depth_at(&code, full.start()) != 0 {
            continue;
        }
        if !starts_line(&code, full.start()) {
            continue;
        }
        if !playwright_engine(&code, qualifier, engine) {
            continue;
        }
        let esc = escape_regex(variable);
        let occ_re = FancyRegex::new(&format!(r"(?<![\w$.]){esc}(?![\w$])")).ok()?;
        let safe_re = FancyRegex::new(&format!(
            r"(?<![\w$.]){esc}\s*\.\s*{SAFE_BROWSER_METHOD}\s*\("
        ))
        .ok()?;
        let total = occ_re.find_iter(&code).flatten().count();
        let direct = safe_re.find_iter(&code).flatten().count();
        if total == direct + 1 {
            return Some(BrowserProbeLeak {
                variable: variable.to_owned(),
            });
        }
    }
    None
}

/// Refusal message for a foreground command executing a leaking browser probe.
pub fn browser_probe_refusal(
    probe: &ForegroundBrowserProbe,
    budget_seconds: u64,
    piped: bool,
) -> String {
    let pipe_note = if piped {
        " Its `| tail` pipe would also withhold its output until it exits: run it without the pipe so its progress streams."
    } else {
        ""
    };
    format!(
        "`{}` binds the launched browser to `{}`. This probe launches a browser and never closes it, so Node will stay alive after its last statement. Put the page work in try {{ … }} finally {{ await {}.close() }}, or use a Playwright test whose browser fixture is cleaned up by the runner. Run in the foreground it would hold this tool for its whole {} s budget and return nothing.{}",
        probe.script, probe.variable, probe.variable, budget_seconds, pipe_note
    )
}

/// Over-budget advice for a leaking browser probe discovered after a cut run.
pub fn browser_probe_over_budget_advice(probe: &ForegroundBrowserProbe) -> String {
    format!(
        "`{}` binds the launched browser to `{}`. This probe launches a browser and never closes it, so Node will stay alive after its last statement. It is not a bigger unit to split, and starting it in the background only moves the hang. Put the page work in try {{ … }} finally {{ await {}.close() }}, or use a Playwright test whose browser fixture is cleaned up by the runner.",
        probe.script, probe.variable, probe.variable
    )
}
