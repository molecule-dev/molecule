package aitools

import (
	"bytes"
	"encoding/json"
	"maps"
)

// ToolSchema is the JSON-schema-backed definition for a single agent tool.
type ToolSchema struct {
	Name        string          `json:"name"`
	Description string          `json:"description"`
	Parameters  json.RawMessage `json:"parameters"`
}

// ToolParameters parses the object schema's properties and required fields for input normalization.
func (s ToolSchema) ToolParameters() ToolParameters {
	var parsed ToolParameters
	if err := json.Unmarshal(s.Parameters, &parsed); err != nil {
		return ToolParameters{}
	}
	return parsed
}

var canonicalToolSchemas = map[string]ToolSchema{
	"list_files": {
		Name:        "list_files",
		Description: "List files and directories at a given path. Returns entry names with type indicators.",
		Parameters: json.RawMessage(`{
  "type": "object",
  "properties": {
    "path": {
      "type": "string",
      "description": "Directory path to list. Omit or use '/' for project root. Supports relative or absolute paths."
    }
  },
  "required": []
}`),
	},

	"read_file": {
		Name: "read_file",
		Description: "Read the full content of one file, or of SEVERAL files in a single call. Always read a " +
			"file before editing it. When you need more than one file — surveying a project, " +
			"gathering the files behind one feature — pass them all as `paths` in ONE call rather " +
			"than calling this tool once per file: same content, a fraction of the time. " +
			"Independent calls go in ONE response: read every file you need together (one `paths` " +
			"call, or several `read_file` calls in the same response) — they run at once. Only a call " +
			"that needs another call’s result waits for it. " +
			"For a @molecule package\u2019s docs call read_molecule_doc instead — one call, the whole " +
			"document. A file that fits one read result comes back whole; do not page through it with " +
			"offset/limit.",
		Parameters: json.RawMessage(`{
  "type": "object",
  "properties": {
    "path": {
      "type": "string",
      "description": "Path to a single file to read (relative or absolute)."
    },
    "paths": {
      "type": "array",
      "items": { "type": "string" },
      "description": "Paths to SEVERAL files to read in one call — preferred whenever you want more than one file. Returns ` + "`files`" + `, one entry per path in the order given, each with that file's content or its own error. Whole files are returned up to what one read result carries; every path past that comes back in the same list marked ` + "`not returned`" + ` — read those next, in their own calls. No file is ever returned in part."
    },
    "offset": {
      "type": "number",
      "description": "First line to return, 1-based. NEGATIVE counts from the end, so ` + "`offset: -30`" + ` is the last 30 lines. Use with ` + "`limit`" + ` to read PART of a large file instead of all of it — never pipe a file through head/tail in the shell."
    },
    "limit": {
      "type": "number",
      "description": "How many lines to return from ` + "`offset`" + `. The result reports ` + "`offset`" + `, ` + "`lines`" + ` and ` + "`totalLines`" + ` so you can ask for the next window."
    }
  },
  "required": []
}`),
	},

	"write_file": {
		Name:        "write_file",
		Description: "Create or overwrite a file with full content. Use edit_file for small targeted changes instead. The result gives the file's line count (and a small file's numbered lines). Independent calls go in ONE response: write every file you already know the content of together — one write_file call per file, different paths, in the same response — instead of one file per round trip. Only a call that needs another call's result waits for it.",
		Parameters: json.RawMessage(`{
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
}`),
	},

	"edit_file": {
		Name:        "edit_file",
		Description: "Make targeted search-and-replace edits to a file. Preferred over write_file for small changes. Send exactly ONE edit form: either a nonempty replacements array (every edit, in order) or a single top-level old_string/new_string pair — never both, and the two forms are not merged. Each old_string must match exactly once in the file, unless that replacement sets replace_all to change every occurrence (a rename, a repeated call). The result shows each edited region as it now reads, with line numbers, so there is no need to re-read the file to check an edit. Independent calls go in ONE response: edits to different files you already know how to make go together in the same response, one edit_file call per file. Only a call that needs another call’s result waits for it.",
		Parameters: json.RawMessage(`{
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
}`),
	},

	"search_files": {
		Name:        "search_files",
		Description: "Search for a text pattern across files using grep. Returns matching lines with file paths and line numbers.",
		Parameters: json.RawMessage(`{
  "type": "object",
  "properties": {
    "pattern": {
      "type": "string",
      "description": "Extended regex (` + "`a|b`" + `, ` + "`(x)+`" + `) or plain text to search for; a pattern that is not a valid regex is searched as plain text."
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
      "description": "Lines of surrounding context to return with each match, like ` + "`grep -C`" + `. Each result carries ` + "`match: true`" + ` for the matching line and ` + "`false`" + ` for context. Use this instead of grepping through the shell."
    }
  },
  "required": ["pattern"]
}`),
	},

	"find_files": {
		Name:        "find_files",
		Description: "Find files by name or glob pattern recursively. Excludes node_modules and .git. Use for discovering files by name (e.g. '*.tsx', 'Dashboard*', 'index.*'). A pattern containing '/' matches the path instead: 'e2e/*.spec.ts', 'src/**/App.tsx', '**/SELECTORS.md'. Several extensions go in one brace group: '*.{ts,tsx}'.",
		Parameters: json.RawMessage(`{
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
}`),
	},

	"create_directory": {
		Name:        "create_directory",
		Description: "Create a directory and any necessary parent directories.",
		Parameters: json.RawMessage(`{
  "type": "object",
  "properties": {
    "path": {
      "type": "string",
      "description": "Directory path to create."
    }
  },
  "required": ["path"]
}`),
	},

	"rename_file": {
		Name:        "rename_file",
		Description: "Rename or move a file or directory.",
		Parameters: json.RawMessage(`{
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
}`),
	},

	"delete_file": {
		Name:        "delete_file",
		Description: "Delete a file.",
		Parameters: json.RawMessage(`{
  "type": "object",
  "properties": {
    "path": {
      "type": "string",
      "description": "Path to the file to delete."
    }
  },
  "required": ["path"]
}`),
	},

	"exec_command": {
		Name: "exec_command",
		Description: "Run a shell command and return its output. Use for build checks, npm commands, verification, etc. " +
			"Pass `run_in_background` for anything long-running: it returns a handle at once instead of " +
			"being cut off at the time limit.",
		Parameters: json.RawMessage(`{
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
      "description": "Start the command DETACHED and return immediately with a handle instead of waiting. Use it for anything that may outrun the ceiling — a full test suite, a production build, a long install. The result gives a log path to read with read_file and an exit-code file that appears when it finishes. Do the next piece of work while it runs; when you need its result, call wait_for_task (one call, no polling)."
    }
  },
  "required": ["command"]
}`),
	},

	"wait_for_task": {
		Name: "wait_for_task",
		Description: "Wait for a command started with `run_in_background` and return its output and exit " +
			"code. Blocks until it finishes or the time budget runs out, then returns — one call, " +
			"no polling. Use it the moment you need that result to continue; never `sleep` and " +
			"read the log by hand. If it is still running when the budget ends, the result says so " +
			"and you can call it again. A suite whose failures keep repeating one cause comes back " +
			"EARLY with that cause named and the tests it hit — start fixing it, and still LET THE RUN " +
			"FINISH, because the run is what names its other causes; the note says so, and names the " +
			"command that stops the run only when that one cause is failing every test. A finished " +
			"run with failures comes back with a note grouping them by cause, so one round of fixes " +
			"covers every cause it found.",
		Parameters: json.RawMessage(`{
  "type": "object",
  "properties": {
    "taskId": {
      "type": "string",
      "description": "The ` + "`taskId`" + ` the background command returned."
    },
    "timeout": {
      "type": "number",
      "description": "Optional time budget in milliseconds. Clamped to this tool’s ceiling."
    }
  },
  "required": ["taskId"]
}`),
	},

	"save_plan": {
		Name:        "save_plan",
		Description: "Save an implementation plan as a markdown file in .agents/plans/. Record registry package decisions in the typed `packages` field, not as Markdown lines or tables: one entry per needed domain. `use` must name the exact package to use or add; `own` and `skip` require that package doc to have been read.",
		Parameters: json.RawMessage(`{
  "type": "object",
  "properties": {
    "name": {
      "type": "string",
      "description": "Short descriptive name for the plan."
    },
    "content": {
      "type": "string",
      "description": "Full plan content in markdown. MUST be a checklist: every actionable step is a ` + "`- [ ]`" + ` checkbox (grouped under short headings) so each one can be flipped to ` + "`- [x]`" + ` in this file as it is completed. This text is for people and is not parsed for package decisions."
    },
    "packages": {
      "type": "array",
      "description": "Typed registry decisions for every domain the request needs. Reasons are retained for people, not graded.",
      "items": {
        "type": "object",
        "properties": {
          "domain": {
            "type": "string",
            "description": "Registry domain, for example ` + "`article`" + ` or ` + "`comment`" + `."
          },
          "decision": {
            "type": "string",
            "enum": ["use", "own", "skip"],
            "description": "Use/add the package, implement the domain yourself, or skip it."
          },
          "package": {
            "type": "string",
            "description": "Exact @molecule/* package identity. Required for ` + "`use`" + `; optional for ` + "`own`/`skip`" + `."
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
}`),
	},

	"load_skill": {
		Name:        "load_skill",
		Description: "Load a skill guide by name. Returns the full SKILL.md content for detailed reference on a topic.",
		Parameters: json.RawMessage(`{
  "type": "object",
  "properties": {
    "name": {
      "type": "string",
      "description": "Skill name (e.g. \"api-patterns\", \"styling\") or relative path to SKILL.md."
    }
  },
  "required": ["name"]
}`),
	},
}

// ToolSchemas returns a fresh copy of the canonical tool schemas shared by the
// agent runtime and documentation (matching TS TOOL_SCHEMAS).
func ToolSchemas() map[string]ToolSchema {
	out := make(map[string]ToolSchema, len(canonicalToolSchemas))
	for k, v := range canonicalToolSchemas {
		v.Parameters = compactSchemaJSON(v.Parameters)
		out[k] = v
	}
	return out
}

// ToolSchemaByName returns a cloned copy of one canonical tool schema.
func ToolSchemaByName(name string) (ToolSchema, bool) {
	s, ok := canonicalToolSchemas[name]
	if !ok {
		return ToolSchema{}, false
	}
	s.Parameters = compactSchemaJSON(s.Parameters)
	return s, true
}

// AllToolSchemaNames returns the list of canonical tool names in stable definition order.
func AllToolSchemaNames() []string {
	return []string{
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
	}
}

func compactSchemaJSON(raw json.RawMessage) json.RawMessage {
	var buf bytes.Buffer
	if err := json.Compact(&buf, raw); err != nil {
		return bytes.Clone(raw)
	}
	return buf.Bytes()
}

// cloneSchemaMap returns a shallow copy of the schema map (used internally).
func cloneSchemaMap(src map[string]ToolSchema) map[string]ToolSchema {
	return maps.Clone(src)
}
