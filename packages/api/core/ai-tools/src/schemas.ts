/**
 * Pure tool schema definitions: name, description, and JSON Schema parameters.
 * No execution logic, no imports beyond types.
 *
 * @module
 */

import type { JSONSchema } from '@molecule/api-ai'

/**
 * JSON-schema-backed definition for a single agent tool.
 */
export interface ToolSchema {
  name: string
  description: string
  parameters: JSONSchema
}

/**
 * Canonical tool schemas shared by the agent runtime and documentation.
 */
export const TOOL_SCHEMAS: Record<string, ToolSchema> = {
  read_file: {
    name: 'read_file',
    description:
      'Read multiple files in one call via `paths` (preferred for 2+ files, e.g. ' +
      '`{"paths":["src/a.ts","src/b.ts"]}`) or a single file via `path`. Independent calls go ' +
      'in ONE response: emit `read_file` alongside independent package lookups ' +
      '(`read_molecule_doc`, `find_package`), searches, or unrelated inspections in the same ' +
      'reply. Skip re-reading files whose current contents are already in context. ' +
      'For `@molecule/*` package docs call `read_molecule_doc` instead. Whole files return in ' +
      'one call; pass `offset`/`limit` only for a slice of a large file.',
    parameters: {
      type: 'object',
      properties: {
        paths: {
          type: 'array',
          items: { type: 'string' },
          description:
            'Preferred for 2+ files: paths to read together in one call (e.g. ' +
            '`["src/a.ts","src/b.ts"]`). Returns `files` in order with whole contents or per-file ' +
            'errors up to the single-result size limit; overflow entries are marked `not returned`.',
        },
        path: {
          type: 'string',
          description: 'Single file path to read (relative or absolute). Use `paths` for 2+ files.',
        },
        offset: {
          type: 'number',
          description:
            '1-based start line for a partial read (negative counts from end, e.g. `offset: -30` ' +
            'for the last 30 lines). Pair with `limit` instead of piping through head/tail.',
        },
        limit: {
          type: 'number',
          description:
            'How many lines to return from `offset`. Result reports `offset`, `lines`, and ' +
            '`totalLines`.',
        },
      },
      required: [],
    },
  },

  write_file: {
    name: 'write_file',
    description:
      'Create or overwrite a single file with full content (prefer `write_files` for 2 to 8 ' +
      'independent files, e.g. ' +
      '`{"files":[{"path":"src/a.ts","content":"..."},{"path":"src/b.ts","content":"..."}]}`). ' +
      'Use `edit_file` (or `edit_files`) for small targeted changes. Independent calls go in ONE ' +
      'response (different paths or unrelated reads/lookups in parallel); only a call that needs ' +
      "another call's result waits for it. Returns the file's line count (and numbered lines for " +
      'small files).',
    parameters: {
      type: 'object',
      properties: {
        intentional_redaction_placeholder: {
          type: 'boolean',
          description:
            'Set true only when intentionally authoring a literal [REDACTED] placeholder. Default false: newly copied output placeholders are refused. This never disables secret-output masking.',
        },
        path: {
          type: 'string',
          description: 'Path to the file to write.',
        },
        content: {
          type: 'string',
          description: 'Full file content to write.',
        },
      },
      required: ['path', 'content'],
    },
  },

  edit_file: {
    name: 'edit_file',
    description:
      'Make targeted search-and-replace edits to a single file (prefer `edit_files` for 2 to 8 ' +
      'independent files, e.g. ' +
      '`{"files":[{"path":"src/a.ts","replacements":[{"old_string":"a","new_string":"b"}]},' +
      '{"path":"src/b.ts","replacements":[{"old_string":"x","new_string":"y"}]}]}`). ' +
      'Send exactly ONE edit form: either a nonempty `replacements` array ' +
      '(every edit, in order) or a single top-level `old_string`/`new_string` pair (never both; ' +
      'the two forms are not merged). Each `old_string` must match exactly once unless ' +
      '`replace_all` is true. Returns edited regions with line numbers so no re-read is needed. ' +
      'Independent calls go in ONE response (different paths or unrelated reads/lookups in ' +
      'parallel); only dependent calls wait.',
    parameters: {
      type: 'object',
      properties: {
        intentional_redaction_placeholder: {
          type: 'boolean',
          description:
            'Set true only when intentionally authoring a literal [REDACTED] placeholder. Default false: newly copied output placeholders are refused. This never disables secret-output masking.',
        },
        path: {
          type: 'string',
          description: 'Path to the file to edit.',
        },
        replacements: {
          type: 'array',
          description:
            'Batch edit form: search-and-replace operations applied sequentially. Use this OR the top-level old_string/new_string pair, never both.',
          items: {
            type: 'object',
            properties: {
              old_string: {
                type: 'string',
                description: 'Exact string to find. Must match exactly once in the file.',
              },
              new_string: {
                type: 'string',
                description: 'Replacement string.',
              },
              replace_all: {
                type: 'boolean',
                description:
                  'Replace every occurrence of old_string instead of requiring exactly one (default false).',
              },
            },
            required: ['old_string', 'new_string'],
          },
        },
        old_string: {
          type: 'string',
          description:
            'Single-edit form: exact string to find. Must match exactly once in the file. Send with new_string, and without replacements.',
        },
        new_string: {
          type: 'string',
          description:
            'Single-edit form: replacement for the top-level old_string. Send with old_string, and without replacements.',
        },
        replace_all: {
          type: 'boolean',
          description:
            'Single-edit form: replace every occurrence of the top-level old_string instead of requiring exactly one (default false).',
        },
      },
      required: ['path'],
    },
  },

  list_files: {
    name: 'list_files',
    description:
      'List files and directories at a given path. Returns entry names with type indicators.',
    parameters: {
      type: 'object',
      properties: {
        path: {
          type: 'string',
          description:
            "Directory path to list. Omit or use '/' for project root. Supports relative or absolute paths.",
        },
      },
      required: [],
    },
  },

  search_files: {
    name: 'search_files',
    description:
      'Search for a text pattern across files using grep. Returns matching lines with file paths and line numbers.',
    parameters: {
      type: 'object',
      properties: {
        pattern: {
          type: 'string',
          description:
            'Extended regex (`a|b`, `(x)+`) or plain text to search for; a pattern that is not a valid regex is searched as plain text.',
        },
        path: {
          type: 'string',
          description: 'Directory to search in. Defaults to project root.',
        },
        include: {
          type: 'string',
          description:
            "File glob pattern to filter files (e.g. '*.ts', '*.tsx'). Several extensions go in one " +
            "brace group of comma-separated alternatives: '*.{ts,tsx,yml,json,md}' (up to 16). Optional.",
        },
        contextLines: {
          type: 'number',
          description:
            'Lines of surrounding context to return with each match, like `grep -C`. Each ' +
            'result carries `match: true` for the matching line and `false` for context. ' +
            'Use this instead of grepping through the shell.',
        },
      },
      required: ['pattern'],
    },
  },

  find_files: {
    name: 'find_files',
    description:
      "Find files by name or glob pattern recursively. Excludes node_modules and .git. Use for discovering files by name (e.g. '*.tsx', 'Dashboard*', 'index.*'). A pattern containing '/' matches the path instead: 'e2e/*.spec.ts', 'src/**/App.tsx', '**/README.md'. Several extensions go in one brace group: '*.{ts,tsx}'.",
    parameters: {
      type: 'object',
      properties: {
        pattern: {
          type: 'string',
          description:
            "File name or glob pattern (e.g. '*.tsx', 'Dashboard*'). A pattern containing '/' is matched against the file's path, so 'src/**/App.tsx' and 'e2e/*.spec.ts' work. Several extensions go in one brace group of comma-separated alternatives: '*.{ts,tsx,yml}' (up to 16).",
        },
        path: {
          type: 'string',
          description: 'Directory to search in. Defaults to project root.',
        },
      },
      required: ['pattern'],
    },
  },

  create_directory: {
    name: 'create_directory',
    description: 'Create a directory and any necessary parent directories.',
    parameters: {
      type: 'object',
      properties: {
        path: {
          type: 'string',
          description: 'Directory path to create.',
        },
      },
      required: ['path'],
    },
  },

  rename_file: {
    name: 'rename_file',
    description: 'Rename or move a file or directory.',
    parameters: {
      type: 'object',
      properties: {
        old_path: {
          type: 'string',
          description: 'Current path of the file or directory.',
        },
        new_path: {
          type: 'string',
          description: 'New path for the file or directory.',
        },
      },
      required: ['old_path', 'new_path'],
    },
  },

  delete_file: {
    name: 'delete_file',
    description: 'Delete a file.',
    parameters: {
      type: 'object',
      properties: {
        path: {
          type: 'string',
          description: 'Path to the file to delete.',
        },
      },
      required: ['path'],
    },
  },

  exec_command: {
    name: 'exec_command',
    description:
      'Run a shell command and return its output. Use for build checks, npm commands, verification, etc. ' +
      'Pass `run_in_background` for anything long-running: it returns a handle at once instead of ' +
      'being cut off at the time limit. ' +
      'Never run unbounded recursive `grep -r` across `node_modules`: use `read_molecule_doc` with ' +
      '`view: "types"` or `view: "search"` to inspect `@molecule/*` packages (platform static ' +
      'quality findings are generated by `check`, not inside `node_modules`).',
    parameters: {
      type: 'object',
      properties: {
        command: {
          type: 'string',
          description: 'Shell command to execute.',
        },
        description: {
          type: 'string',
          description:
            'One short sentence saying WHY you are running this (e.g. "Run the unit tests to confirm the fix"). Shown to the person watching in place of the raw command.',
        },
        cwd: {
          type: 'string',
          description: 'Working directory. Defaults to project root.',
        },
        timeout: {
          type: 'number',
          description:
            "Optional time budget in milliseconds. Clamped to this tool's ceiling: asking for more applies and reports the ceiling, so split work into smaller commands instead of re-running the same long one.",
        },
        run_in_background: {
          type: 'boolean',
          description:
            'Start the command DETACHED and return immediately with a handle instead of waiting. ' +
            'Use it for anything that may outrun the ceiling (a full test suite, a production ' +
            'build, a long install). The result gives a log path to read with read_file and an ' +
            'exit-code file that appears when it finishes. Do the next piece of work while it ' +
            'runs; when you need its result, call wait_for_task (one call, no polling).',
        },
      },
      required: ['command'],
    },
  },

  wait_for_task: {
    name: 'wait_for_task',
    description:
      'Wait for a command started with `run_in_background` and return its output and exit ' +
      'code. Blocks until it finishes or the time budget runs out, then returns (one call, ' +
      'no polling). Use it the moment you need that result to continue; never `sleep` and ' +
      'read the log by hand. If it is still running when the budget ends, the result says so ' +
      'and you can call it again. A suite whose failures keep repeating one cause comes back ' +
      'EARLY with that cause named and the tests it hit: start fixing it, and still LET THE RUN ' +
      'FINISH, because the run is what names its other causes; the note says so, and names the ' +
      'command that stops the run only when that one cause is failing every test. A finished ' +
      'run with failures comes back with a note grouping them by cause, so one round of fixes ' +
      'covers every cause it found.',
    parameters: {
      type: 'object',
      properties: {
        taskId: {
          type: 'string',
          description: 'The `taskId` the background command returned.',
        },
        timeout: {
          type: 'number',
          description: 'Optional time budget in milliseconds. Clamped to this tool’s ceiling.',
        },
      },
      required: ['taskId'],
    },
  },

  save_plan: {
    name: 'save_plan',
    description:
      'Save an implementation plan as a markdown file in .agents/plans/. Record registry package decisions in the typed `packages` field, not as Markdown lines or tables: one entry per needed domain. `use` must name the exact package to use or add; `own` and `skip` require that package doc to have been read.',
    parameters: {
      type: 'object',
      properties: {
        name: {
          type: 'string',
          description: 'Short descriptive name for the plan.',
        },
        content: {
          type: 'string',
          description:
            'Full plan content in markdown. MUST be a checklist: every actionable step is a `- [ ]` checkbox (grouped under short headings) so each one can be flipped to `- [x]` in this file as it is completed. This text is for people and is not parsed for package decisions.',
        },
        packages: {
          type: 'array',
          description:
            'Typed registry decisions for every domain the request needs. Reasons are retained for people, not graded.',
          items: {
            type: 'object',
            properties: {
              domain: {
                type: 'string',
                description: 'Registry domain, for example `article` or `comment`.',
              },
              decision: {
                type: 'string',
                enum: ['use', 'own', 'skip'],
                description: 'Use/add the package, implement the domain yourself, or skip it.',
              },
              package: {
                type: 'string',
                description:
                  'Exact @molecule/* package identity. Required for `use`; optional for `own`/`skip`.',
              },
              reason: {
                type: 'string',
                description: 'Human-readable rationale in any language; its wording is not judged.',
              },
              config: {
                type: 'array',
                items: { type: 'string' },
                description:
                  'Documented configuration field names selected for a declared app capability.',
              },
            },
            required: ['domain', 'decision', 'reason'],
          },
        },
      },
      required: ['name', 'content'],
    },
  },

  load_skill: {
    name: 'load_skill',
    description:
      'Load a skill guide by name. Returns the full SKILL.md content for detailed reference on a topic.',
    parameters: {
      type: 'object',
      properties: {
        name: {
          type: 'string',
          description: 'Skill name (e.g. "database", "security") or relative path to SKILL.md.',
        },
      },
      required: ['name'],
    },
  },
} as const
