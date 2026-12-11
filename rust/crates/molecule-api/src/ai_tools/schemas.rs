//! Pure tool schema definitions — name, description, and JSON Schema parameters.

use indexmap::IndexMap;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use crate::ai::Tool;

/// JSON-schema-backed definition for a single agent tool.
#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
pub struct ToolSchema {
    pub name: String,
    pub description: String,
    pub parameters: Value,
}

impl ToolSchema {
    pub fn to_tool_definition(&self) -> Tool {
        Tool {
            name: self.name.clone(),
            description: self.description.clone(),
            input_schema: self.parameters.clone(),
        }
    }
}

/// Ordered canonical tool names matching `@molecule/api-ai-tools` `TOOL_SCHEMAS`.
pub const ALL_TOOL_SCHEMA_NAMES: &[&str] = &[
    "list_files",
    "read_file",
    "write_file",
    "edit_file",
    "search_files",
    "find_files",
    "create_directory",
    "rename_file",
    "delete_file",
    "exec_command",
    "wait_for_task",
    "save_plan",
    "load_skill",
];

/// Canonical registry of all shared AI agent tool JSON schemas.
pub struct ToolSchemas;

impl ToolSchemas {
    /// Return every canonical tool schema in declaration order.
    pub fn all() -> IndexMap<String, ToolSchema> {
        tool_schemas()
    }

    /// Look up one canonical tool schema by exact name.
    pub fn get(name: &str) -> Option<ToolSchema> {
        tool_schema_by_name(name)
    }

    /// Return all canonical tool schema names in declaration order.
    pub fn names() -> &'static [&'static str] {
        ALL_TOOL_SCHEMA_NAMES
    }

    pub fn list_files() -> ToolSchema {
        ToolSchema {
            name: "list_files".to_owned(),
            description: "List files and directories at a given path. Returns entry names with type indicators.".to_owned(),
            parameters: json!({
                "type": "object",
                "properties": {
                    "path": {
                        "type": "string",
                        "description": "Directory path to list. Omit or use '/' for project root. Supports relative or absolute paths."
                    }
                },
                "required": []
            }),
        }
    }

    pub fn read_file() -> ToolSchema {
        ToolSchema {
            name: "read_file".to_owned(),
            description: concat!(
                "Read the full content of one file, or of SEVERAL files in a single call. Always read a ",
                "file before editing it. When you need more than one file — surveying a project, ",
                "gathering the files behind one feature — pass them all as `paths` in ONE call rather ",
                "than calling this tool once per file: same content, a fraction of the time. ",
                "Independent calls go in ONE response: read every file you need together (one `paths` ",
                "call, or several `read_file` calls in the same response) — they run at once. Only a call ",
                "that needs another call’s result waits for it. ",
                "For a @molecule package’s docs call read_molecule_doc instead — one call, the whole ",
                "document. A file that fits one read result comes back whole; do not page through it with ",
                "offset/limit."
            ).to_owned(),
            parameters: json!({
                "type": "object",
                "properties": {
                    "path": {
                        "type": "string",
                        "description": "Path to a single file to read (relative or absolute)."
                    },
                    "paths": {
                        "type": "array",
                        "items": { "type": "string" },
                        "description": concat!(
                            "Paths to SEVERAL files to read in one call — preferred whenever you want more ",
                            "than one file. Returns `files`, one entry per path in the order given, each ",
                            "with that file's content or its own error. Whole files are returned up to what one ",
                            "read result carries; every path past that comes back in the same list marked ",
                            "`not returned` — read those next, in their own calls. No file is ever returned in part."
                        )
                    },
                    "offset": {
                        "type": "number",
                        "description": concat!(
                            "First line to return, 1-based. NEGATIVE counts from the end, so `offset: -30` ",
                            "is the last 30 lines. Use with `limit` to read PART of a large file instead of ",
                            "all of it — never pipe a file through head/tail in the shell."
                        )
                    },
                    "limit": {
                        "type": "number",
                        "description": concat!(
                            "How many lines to return from `offset`. The result reports `offset`, `lines` ",
                            "and `totalLines` so you can ask for the next window."
                        )
                    }
                },
                "required": []
            }),
        }
    }

    pub fn write_file() -> ToolSchema {
        ToolSchema {
            name: "write_file".to_owned(),
            description: "Create or overwrite a file with full content. Use edit_file for small targeted changes instead. The result gives the file's line count (and a small file's numbered lines). Independent calls go in ONE response: write every file you already know the content of together — one write_file call per file, different paths, in the same response — instead of one file per round trip. Only a call that needs another call's result waits for it.".to_owned(),
            parameters: json!({
                "type": "object",
                "properties": {
                    "intentional_redaction_placeholder": {
                        "type": "boolean",
                        "description": "Set true only when intentionally authoring a literal [REDACTED] placeholder. Default false: newly copied output placeholders are refused. This never disables secret-output masking."
                    },
                    "path": {
                        "type": "string",
                        "description": "Path to the file to write."
                    },
                    "content": {
                        "type": "string",
                        "description": "Full file content to write."
                    }
                },
                "required": ["path", "content"]
            }),
        }
    }

    pub fn edit_file() -> ToolSchema {
        ToolSchema {
            name: "edit_file".to_owned(),
            description: "Make targeted search-and-replace edits to a file. Preferred over write_file for small changes. Send exactly ONE edit form: either a nonempty replacements array (every edit, in order) or a single top-level old_string/new_string pair — never both, and the two forms are not merged. Each old_string must match exactly once in the file, unless that replacement sets replace_all to change every occurrence (a rename, a repeated call). The result shows each edited region as it now reads, with line numbers, so there is no need to re-read the file to check an edit. Independent calls go in ONE response: edits to different files you already know how to make go together in the same response, one edit_file call per file. Only a call that needs another call’s result waits for it.".to_owned(),
            parameters: json!({
                "type": "object",
                "properties": {
                    "intentional_redaction_placeholder": {
                        "type": "boolean",
                        "description": "Set true only when intentionally authoring a literal [REDACTED] placeholder. Default false: newly copied output placeholders are refused. This never disables secret-output masking."
                    },
                    "path": {
                        "type": "string",
                        "description": "Path to the file to edit."
                    },
                    "replacements": {
                        "type": "array",
                        "description": "Batch edit form: search-and-replace operations applied sequentially. Use this OR the top-level old_string/new_string pair, never both.",
                        "items": {
                            "type": "object",
                            "properties": {
                                "old_string": {
                                    "type": "string",
                                    "description": "Exact string to find. Must match exactly once in the file."
                                },
                                "new_string": {
                                    "type": "string",
                                    "description": "Replacement string."
                                },
                                "replace_all": {
                                    "type": "boolean",
                                    "description": "Replace every occurrence of old_string instead of requiring exactly one (default false)."
                                }
                            },
                            "required": ["old_string", "new_string"]
                        }
                    },
                    "old_string": {
                        "type": "string",
                        "description": "Single-edit form: exact string to find. Must match exactly once in the file. Send with new_string, and without replacements."
                    },
                    "new_string": {
                        "type": "string",
                        "description": "Single-edit form: replacement for the top-level old_string. Send with old_string, and without replacements."
                    },
                    "replace_all": {
                        "type": "boolean",
                        "description": "Single-edit form: replace every occurrence of the top-level old_string instead of requiring exactly one (default false)."
                    }
                },
                "required": ["path"]
            }),
        }
    }

    pub fn search_files() -> ToolSchema {
        ToolSchema {
            name: "search_files".to_owned(),
            description: "Search for a text pattern across files using grep. Returns matching lines with file paths and line numbers.".to_owned(),
            parameters: json!({
                "type": "object",
                "properties": {
                    "pattern": {
                        "type": "string",
                        "description": "Extended regex (`a|b`, `(x)+`) or plain text to search for; a pattern that is not a valid regex is searched as plain text."
                    },
                    "path": {
                        "type": "string",
                        "description": "Directory to search in. Defaults to project root."
                    },
                    "include": {
                        "type": "string",
                        "description": "File glob pattern to filter files (e.g. '*.ts', '*.tsx'). Several extensions go in one brace group of comma-separated alternatives: '*.{ts,tsx,yml,json,md}' (up to 16). Optional."
                    },
                    "contextLines": {
                        "type": "number",
                        "description": "Lines of surrounding context to return with each match, like `grep -C`. Each result carries `match: true` for the matching line and `false` for context. Use this instead of grepping through the shell."
                    }
                },
                "required": ["pattern"]
            }),
        }
    }

    pub fn find_files() -> ToolSchema {
        ToolSchema {
            name: "find_files".to_owned(),
            description: "Find files by name or glob pattern recursively. Excludes node_modules and .git. Use for discovering files by name (e.g. '*.tsx', 'Dashboard*', 'index.*'). A pattern containing '/' matches the path instead: 'e2e/*.spec.ts', 'src/**/App.tsx', '**/SELECTORS.md'. Several extensions go in one brace group: '*.{ts,tsx}'.".to_owned(),
            parameters: json!({
                "type": "object",
                "properties": {
                    "pattern": {
                        "type": "string",
                        "description": "File name or glob pattern (e.g. '*.tsx', 'Dashboard*'). A pattern containing '/' is matched against the file's path, so 'src/**/App.tsx' and 'e2e/*.spec.ts' work. Several extensions go in one brace group of comma-separated alternatives: '*.{ts,tsx,yml}' (up to 16)."
                    },
                    "path": {
                        "type": "string",
                        "description": "Directory to search in. Defaults to project root."
                    }
                },
                "required": ["pattern"]
            }),
        }
    }

    pub fn create_directory() -> ToolSchema {
        ToolSchema {
            name: "create_directory".to_owned(),
            description: "Create a directory and any necessary parent directories.".to_owned(),
            parameters: json!({
                "type": "object",
                "properties": {
                    "path": {
                        "type": "string",
                        "description": "Directory path to create."
                    }
                },
                "required": ["path"]
            }),
        }
    }

    pub fn rename_file() -> ToolSchema {
        ToolSchema {
            name: "rename_file".to_owned(),
            description: "Rename or move a file or directory.".to_owned(),
            parameters: json!({
                "type": "object",
                "properties": {
                    "old_path": {
                        "type": "string",
                        "description": "Current path of the file or directory."
                    },
                    "new_path": {
                        "type": "string",
                        "description": "New path for the file or directory."
                    }
                },
                "required": ["old_path", "new_path"]
            }),
        }
    }

    pub fn delete_file() -> ToolSchema {
        ToolSchema {
            name: "delete_file".to_owned(),
            description: "Delete a file.".to_owned(),
            parameters: json!({
                "type": "object",
                "properties": {
                    "path": {
                        "type": "string",
                        "description": "Path to the file to delete."
                    }
                },
                "required": ["path"]
            }),
        }
    }

    pub fn exec_command() -> ToolSchema {
        ToolSchema {
            name: "exec_command".to_owned(),
            description: concat!(
                "Run a shell command and return its output. Use for build checks, npm commands, verification, etc. ",
                "Pass `run_in_background` for anything long-running: it returns a handle at once instead of ",
                "being cut off at the time limit."
            ).to_owned(),
            parameters: json!({
                "type": "object",
                "properties": {
                    "command": {
                        "type": "string",
                        "description": "Shell command to execute."
                    },
                    "description": {
                        "type": "string",
                        "description": "One short sentence saying WHY you are running this (e.g. \"Run the unit tests to confirm the fix\"). Shown to the person watching in place of the raw command."
                    },
                    "cwd": {
                        "type": "string",
                        "description": "Working directory. Defaults to project root."
                    },
                    "timeout": {
                        "type": "number",
                        "description": "Optional time budget in milliseconds. Clamped to this tool's ceiling — ask for more and the ceiling applies and is reported, so split the work into smaller commands instead of re-running the same long one."
                    },
                    "run_in_background": {
                        "type": "boolean",
                        "description": concat!(
                            "Start the command DETACHED and return immediately with a handle instead of waiting. ",
                            "Use it for anything that may outrun the ceiling — a full test suite, a production ",
                            "build, a long install. The result gives a log path to read with read_file and an ",
                            "exit-code file that appears when it finishes. Do the next piece of work while it ",
                            "runs; when you need its result, call wait_for_task (one call, no polling)."
                        )
                    }
                },
                "required": ["command"]
            }),
        }
    }

    pub fn wait_for_task() -> ToolSchema {
        ToolSchema {
            name: "wait_for_task".to_owned(),
            description: concat!(
                "Wait for a command started with `run_in_background` and return its output and exit ",
                "code. Blocks until it finishes or the time budget runs out, then returns — one call, ",
                "no polling. Use it the moment you need that result to continue; never `sleep` and ",
                "read the log by hand. If it is still running when the budget ends, the result says so ",
                "and you can call it again. A suite whose failures keep repeating one cause comes back ",
                "EARLY with that cause named and the tests it hit — start fixing it, and still LET THE RUN ",
                "FINISH, because the run is what names its other causes; the note says so, and names the ",
                "command that stops the run only when that one cause is failing every test. A finished ",
                "run with failures comes back with a note grouping them by cause, so one round of fixes ",
                "covers every cause it found."
            ).to_owned(),
            parameters: json!({
                "type": "object",
                "properties": {
                    "taskId": {
                        "type": "string",
                        "description": "The `taskId` the background command returned."
                    },
                    "timeout": {
                        "type": "number",
                        "description": "Optional time budget in milliseconds. Clamped to this tool’s ceiling."
                    }
                },
                "required": ["taskId"]
            }),
        }
    }

    pub fn save_plan() -> ToolSchema {
        ToolSchema {
            name: "save_plan".to_owned(),
            description: "Save an implementation plan as a markdown file in .agents/plans/. Record registry package decisions in the typed `packages` field, not as Markdown lines or tables: one entry per needed domain. `use` must name the exact package to use or add; `own` and `skip` require that package doc to have been read.".to_owned(),
            parameters: json!({
                "type": "object",
                "properties": {
                    "name": {
                        "type": "string",
                        "description": "Short descriptive name for the plan."
                    },
                    "content": {
                        "type": "string",
                        "description": "Full plan content in markdown. MUST be a checklist: every actionable step is a `- [ ]` checkbox (grouped under short headings) so each one can be flipped to `- [x]` in this file as it is completed. This text is for people and is not parsed for package decisions."
                    },
                    "packages": {
                        "type": "array",
                        "description": "Typed registry decisions for every domain the request needs. Reasons are retained for people, not graded.",
                        "items": {
                            "type": "object",
                            "properties": {
                                "domain": {
                                    "type": "string",
                                    "description": "Registry domain, for example `article` or `comment`."
                                },
                                "decision": {
                                    "type": "string",
                                    "enum": ["use", "own", "skip"],
                                    "description": "Use/add the package, implement the domain yourself, or skip it."
                                },
                                "package": {
                                    "type": "string",
                                    "description": "Exact @molecule/* package identity. Required for `use`; optional for `own`/`skip`."
                                },
                                "reason": {
                                    "type": "string",
                                    "description": "Human-readable rationale in any language; its wording is not judged."
                                },
                                "config": {
                                    "type": "array",
                                    "items": { "type": "string" },
                                    "description": "Documented configuration field names selected for a declared app capability."
                                }
                            },
                            "required": ["domain", "decision", "reason"]
                        }
                    }
                },
                "required": ["name", "content"]
            }),
        }
    }

    pub fn load_skill() -> ToolSchema {
        ToolSchema {
            name: "load_skill".to_owned(),
            description: "Load a skill guide by name. Returns the full SKILL.md content for detailed reference on a topic.".to_owned(),
            parameters: json!({
                "type": "object",
                "properties": {
                    "name": {
                        "type": "string",
                        "description": "Skill name (e.g. \"api-patterns\", \"styling\") or relative path to SKILL.md."
                    }
                },
                "required": ["name"]
            }),
        }
    }
}

/// Return all canonical tool schemas keyed by tool name in canonical order.
pub fn tool_schemas() -> IndexMap<String, ToolSchema> {
    let mut map = IndexMap::with_capacity(ALL_TOOL_SCHEMA_NAMES.len());
    for &name in ALL_TOOL_SCHEMA_NAMES {
        if let Some(schema) = tool_schema_by_name(name) {
            map.insert(name.to_owned(), schema);
        }
    }
    map
}

/// Look up a single canonical tool schema by name.
pub fn tool_schema_by_name(name: &str) -> Option<ToolSchema> {
    match name {
        "list_files" => Some(ToolSchemas::list_files()),
        "read_file" => Some(ToolSchemas::read_file()),
        "write_file" => Some(ToolSchemas::write_file()),
        "edit_file" => Some(ToolSchemas::edit_file()),
        "search_files" => Some(ToolSchemas::search_files()),
        "find_files" => Some(ToolSchemas::find_files()),
        "create_directory" => Some(ToolSchemas::create_directory()),
        "rename_file" => Some(ToolSchemas::rename_file()),
        "delete_file" => Some(ToolSchemas::delete_file()),
        "exec_command" => Some(ToolSchemas::exec_command()),
        "wait_for_task" => Some(ToolSchemas::wait_for_task()),
        "save_plan" => Some(ToolSchemas::save_plan()),
        "load_skill" => Some(ToolSchemas::load_skill()),
        _ => None,
    }
}
