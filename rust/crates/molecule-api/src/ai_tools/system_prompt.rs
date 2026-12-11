//! Skill discovery and composable coding-agent system prompt builder.

use std::sync::LazyLock;

use regex_lite::Regex;

use super::schemas::tool_schema_by_name;
use super::types::{DirEntryType, ExecutionBackend, PromptContext, SkillEntry};

static SKILL_FRONTMATTER_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?s)^---\n(.*?)\n---").expect("valid regex"));
static SKILL_HEADING_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?m)^#\s+(.+)").expect("valid regex"));
static SKILL_NAME_FIELD_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?m)^name:\s*(.+)$").expect("valid regex"));
static SKILL_DESC_FIELD_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?m)^description:\s*(.+)$").expect("valid regex"));

fn prompt_tool_description(name: &str) -> Option<&'static str> {
    match name {
        "list_files" => Some("Browse the file tree"),
        "read_file" => Some("Read any source file"),
        "write_file" => Some("Create or overwrite files (full content)"),
        "edit_file" => Some("Make targeted search-and-replace edits (preferred for small changes)"),
        "search_files" => Some("Search for text patterns across files (grep)"),
        "find_files" => Some(
            r#"Find files by name/glob pattern recursively (a pattern with "/" matches the path)"#,
        ),
        "create_directory" => Some("Create directories (with parents)"),
        "rename_file" => Some("Rename or move files and directories"),
        "delete_file" => Some("Remove files"),
        "exec_command" => Some("Run shell commands (build checks, npm, verification)"),
        "save_plan" => Some("Save an implementation plan as markdown"),
        "load_skill" => Some("Load a skill guide for detailed reference on a topic"),
        _ => None,
    }
}

/// Scans `.agents/skills/` and `.claude/skills/` in `backend.project_root()` for `SKILL.md`
/// files and extracts `name` and `description` from YAML frontmatter (or first heading).
pub async fn discover_skills(backend: &dyn ExecutionBackend) -> Vec<SkillEntry> {
    let root = backend.project_root().to_string();
    let mut skills = Vec::new();
    for skill_dir in [".agents/skills", ".claude/skills"] {
        let dir_path = format!("{root}/{skill_dir}");
        let Ok(entries) = backend.read_dir(&dir_path).await else {
            continue;
        };
        for entry in entries {
            if entry.entry_type != DirEntryType::Directory {
                continue;
            }
            let skill_md_path = format!("{dir_path}/{}/SKILL.md", entry.name);
            let Ok(content) = backend.read_file(&skill_md_path).await else {
                continue;
            };
            let rel_path = format!("{skill_dir}/{}/SKILL.md", entry.name);
            let Some(fm) = SKILL_FRONTMATTER_RE.captures(&content) else {
                let desc = SKILL_HEADING_RE
                    .captures(&content)
                    .and_then(|c| c.get(1))
                    .map(|m| m.as_str().trim().to_string())
                    .unwrap_or_else(|| entry.name.clone());
                skills.push(SkillEntry {
                    name: entry.name,
                    description: desc,
                    path: rel_path,
                });
                continue;
            };
            let frontmatter = fm.get(1).map(|m| m.as_str()).unwrap_or("");
            let name = SKILL_NAME_FIELD_RE
                .captures(frontmatter)
                .and_then(|c| c.get(1))
                .map(|m| m.as_str().trim().to_string())
                .unwrap_or_else(|| entry.name.clone());
            let description = SKILL_DESC_FIELD_RE
                .captures(frontmatter)
                .and_then(|c| c.get(1))
                .map(|m| m.as_str().trim().to_string())
                .unwrap_or_else(|| entry.name.clone());
            skills.push(SkillEntry {
                name,
                description,
                path: rel_path,
            });
        }
    }
    skills
}

/// Assembles a composable coding-agent system prompt from [`PromptContext`].
pub fn build_agent_prompt(ctx: &PromptContext) -> String {
    let mut sections: Vec<String> = Vec::new();

    sections.push(format!(
        "You are {}, an AI coding agent with full access to the project at `{}`.",
        ctx.agent_name, ctx.project_root
    ));

    let mut tool_lines: Vec<String> = Vec::new();
    for name in &ctx.tools {
        if let Some(desc) = prompt_tool_description(name) {
            tool_lines.push(format!("- **{name}** — {desc}"));
        } else if let Some(schema) = tool_schema_by_name(name) {
            tool_lines.push(format!("- **{name}** — {}", schema.description));
        }
    }
    if !tool_lines.is_empty() {
        sections.push(format!("\n## Available Tools\n\n{}", tool_lines.join("\n")));
    }

    sections.push(
        r#"
## Coding Rules

1. **Always read before editing.** Use read_file to understand the current content before making changes with edit_file or write_file. Never guess file contents.
2. **Use edit_file for small changes.** When modifying a few lines in an existing file, use edit_file with precise search-and-replace. Use write_file only for new files or complete rewrites.
3. **Implement fully.** Do not stop partway through a task. Do not describe remaining work — just do it. Do not ask "would you like me to continue?" — always continue.
4. **Verify your changes.** After editing, use exec_command to run build checks or type-checks to catch errors immediately. Fix any errors before moving on.
5. **Search before inventing.** Use search_files and find_files to discover existing patterns, utilities, and conventions before writing new code. Reuse what exists.
6. **Keep changes minimal.** Fix what was asked. Do not refactor surrounding code, add comments to unchanged code, or "improve" things that weren't requested.

## Tool Argument Formatting

When passing file content to write_file or edit_file, use real newlines in the JSON string value — NOT literal \\n escape sequences. Your tool arguments are JSON-parsed, so a JSON string `"line1\nline2"` produces actual newlines. Never double-escape.

For edit_file: each old_string must match **exactly once** in the file. If it matches 0 times, you have the wrong string. If it matches multiple times, include more surrounding context to make it unique."#
            .to_string(),
    );

    if let Some(docs) = ctx.project_docs.as_deref().filter(|s| !s.is_empty()) {
        sections.push(format!("\n## Project Guidelines\n\n{docs}"));
    }

    if let Some(discovered) = ctx.discovered_skills.as_deref()
        && !discovered.is_empty()
    {
        let skill_lines: Vec<String> = discovered
            .iter()
            .map(|s| format!("- **{}** — {} → `{}`", s.name, s.description, s.path))
            .collect();
        sections.push(format!(
            "\n## Available Skills\n\nThe project has detailed skill guides. Use `load_skill` to read them when relevant:\n{}",
            skill_lines.join("\n")
        ));
    }

    if let Some(skills) = ctx.skills.as_deref()
        && !skills.is_empty()
    {
        sections.push(format!("\n## Reference\n\n{}", skills.join("\n\n")));
    }

    if let Some(custom) = ctx.custom_sections.as_deref() {
        for section in custom {
            sections.push(format!("\n{section}"));
        }
    }

    sections.join("\n")
}
