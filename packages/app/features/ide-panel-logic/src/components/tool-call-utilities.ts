/**
 * Pure utility functions for tool call display.
 *
 * Extracted from ToolCallCard for testability — these functions have no
 * React dependencies and can be unit-tested directly. Their translations go
 * through the CALLER's translate function (first parameter, typed
 * `TranslateFunction` from `@molecule/app-i18n` — a type-only import, erased
 * at runtime), never the package-static `t`, so a framework port passes its
 * own binding and a live locale switch re-renders.
 *
 * @module
 */

import type { TranslateFunction } from '@molecule/app-i18n'

type Inp = Record<string, unknown>

/** Raw tool output shape. */
export type ToolOutput = Record<string, unknown> | string | null | undefined

/**
 * Read a model-supplied field as a string.
 *
 * Tool input is authored by a language model. Its schema says a field is a string; that
 * is a request, and models miss it — `{ label: 'x' }` where a string was declared is the
 * shape that blanked production on 2026-08-14. `as string` on one of these fields is a
 * lie the compiler cannot catch, so every field this module reads goes through here
 * instead: anything that isn't string-like becomes `undefined` and each call site's
 * existing empty-value handling takes over.
 *
 * @param value - The raw field value.
 * @returns The string, or `undefined` when the value cannot be one.
 */
export function str(value: unknown): string | undefined {
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  return undefined
}

/**
 * Read a model-supplied field as a number.
 *
 * The numeric twin of {@link str}, and it hides in the same way: `out.exitCode as number`
 * on an object passes `!= null` and `!== 0`, so the guard reads as satisfied and the
 * object goes straight into JSX. Numeric-looking strings are accepted because providers
 * routinely send them.
 *
 * @param value - The raw field value.
 * @returns The number, or `undefined` when the value cannot be one.
 */
export function num(value: unknown): number | undefined {
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value)
    return Number.isFinite(parsed) ? parsed : undefined
  }
  return undefined
}

/**
 * Extracts the last path segment from a file path (e.g. "a/b/c.ts" → "c.ts").
 * @param path - The file path to extract the basename from.
 * @returns The basename string, or empty string if path is undefined.
 */
export function basename(path: string | undefined): string {
  if (!path) return ''
  return path.split('/').pop() ?? path
}

/**
 * Path of a `@molecule/*` package's README.md inside the sandbox, where every
 * package is pre-installed. Used by the find_package / read_molecule_doc cards
 * so clicking a package opens its docs in the editor. The filename here must
 * stay the one npm tarballs actually ship — `molecule-doc-path-reality.test.ts`
 * anchors it against the real installed fleet, because a doc-file rename that
 * missed this consumer (MOLECULE.md → README.md, 2026-08-04) silently broke
 * every card click: the editor opened a path that no longer existed.
 * @param packageName - The package name, with or without the `@molecule/` prefix.
 * @returns The absolute sandbox path to the package's README.md, or null for
 * a name that isn't a plain molecule package slug.
 */
export function moleculeDocPath(packageName: string | undefined): string | null {
  if (!packageName) return null
  const bare = packageName.trim().replace(/^@molecule\//, '')
  if (!/^[a-z0-9-]+$/.test(bare)) return null
  return `/workspace/node_modules/@molecule/${bare}/README.md`
}

/** Truncate a string to `max` characters with a trailing ellipsis. */
function truncate(value: string, max = 60): string {
  return value.length > max ? `${value.slice(0, max)}…` : value
}

/** How many file names a multi-file `read_file` label spells out before counting the rest. */
const MAX_LABEL_FILES = 3

/**
 * The files a `read_file` call asked for. The tool takes either one `path` or
 * several in `paths` (a batch read); every place that shows the call reads
 * both through here so a batch never renders as a bare "Read".
 * @param input - The raw `read_file` input payload.
 * @returns The requested paths, in order (empty while the input is still streaming in).
 */
export function readFilePaths(input: unknown): string[] {
  const inp = (input ?? {}) as Inp
  if (Array.isArray(inp.paths))
    return inp.paths.filter((p): p is string => typeof p === 'string' && p !== '')
  const one = str(inp.path)
  return one ? [one] : []
}

/**
 * The `read_file` paths that contribute a NAME to the card label, each paired
 * with the name it renders as. A path with no basename (`src/`, `/`) names
 * nothing, so it is dropped here — and because the label's `code` segments and
 * their click targets are indexed off the SAME list, dropping it here keeps
 * them aligned. Deriving the click target from {@link readFilePaths} instead
 * made every name after a nameless path open the wrong file (a batch of
 * `['src/', 'App.tsx']` rendered `` `App.tsx` `` but opened `src/`).
 *
 * @param input - The raw `read_file` input payload.
 * @returns The named entries, in request order (empty while input streams in).
 */
export function readFileLabelEntries(input: unknown): Array<{ name: string; path: string }> {
  const entries: Array<{ name: string; path: string }> = []
  for (const path of readFilePaths(input)) {
    const name = basename(path)
    if (name !== '') entries.push({ name, path })
  }
  return entries
}

/**
 * Human-readable label for a tool call (e.g. "Edit `ChatPanel.tsx`").
 * @param t - The caller's translate function (React passes `useTranslation()`'s `t`).
 * @param name - The tool name (e.g. "write_file", "exec_command").
 * @param input - The raw tool input payload.
 * @returns A formatted label string with backtick-wrapped filenames.
 */
export function toolLabel(t: TranslateFunction, name: string, input: unknown): string {
  const inp = (input ?? {}) as Inp
  const path = str(inp.path)
  const cmd = str(inp.command)
  const pattern = str(inp.pattern)
  const url = str(inp.url)

  // Wrap a value in a leading-space + backticks, or return '' when it's empty.
  // While a tool call streams, its input arrives a beat after the block is
  // created, so path/pattern/command are briefly undefined — emitting `Read ``
  // (empty backticks) flashed before the real filename. Drop the backticks
  // entirely until there's a value, so the label reads "Read" then "Read `x.ts`".
  //
  // The backticks are MARKUP: the card's label renderer splits the finished
  // string on `` `([^`]+)` `` to turn each span into a clickable code segment
  // (for a batch read_file, indexed against the very entries named here). A
  // value carrying its own backtick — a file named `a`b.ts`, a command using
  // command substitution — therefore closes the span early: the rendered label
  // shreds, and the extra fragment pairs shift the entry indexing so a span
  // holding SEPARATOR text became clickable and opened the next file. Backtick
  // is not a character filenames or commands need rendered verbatim in a
  // one-line label, so it is substituted (never dropped — the value stays one
  // span, in position) and every label this module emits is split-safe.
  const code = (value: string): string => (value ? ` \`${value.replace(/`/g, "'")}\`` : '')

  // Every English word below goes through `t` (`ide.tool.*`, the ide locale bond) with
  // the same English as `defaultValue`, so a non-English locale translates the label
  // while the file names, commands and other data segments (the `` `backticks` ``) stay
  // as they are — they are data the card's label renderer turns into code spans, and a
  // translation moves them through its own `{{placeholder}}`s.
  switch (name) {
    case 'list_files':
      return `${t('ide.tool.list', undefined, { defaultValue: 'List' })}${code(basename(path) || 'project')}`
    case 'read_file': {
      // One call can read several files (`paths`): name the first few, count the rest.
      // A path with no basename (`src/`, `/`) names nothing, so it must not
      // take one of the named slots: the old map-then-slice put the empty
      // string in the list and the label read "Read , `b.ts`". Those files are
      // still counted in the "+N more" tally. The named list comes from
      // {@link readFileLabelEntries} so the card's click targets index the same
      // entries this label spells out.
      const files = readFilePaths(input)
      const named = readFileLabelEntries(input)
        .slice(0, MAX_LABEL_FILES)
        .map((entry) => code(entry.name).trim())
      const more = files.length - named.length
      return `${t('ide.tool.read', undefined, { defaultValue: 'Read' })}${named.length ? ` ${named.join(', ')}` : ''}${more > 0 ? ` ${t('ide.tool.readMore', { count: more }, { defaultValue: '+{{count}} more' })}` : ''}`
    }
    case 'write_file':
      return `${t('ide.tool.write', undefined, { defaultValue: 'Write' })}${code(basename(path))}`
    case 'edit_file':
      return `${t('ide.tool.edit', undefined, { defaultValue: 'Edit' })}${code(basename(path))}`
    case 'search_files':
      return `${t('ide.tool.search', undefined, { defaultValue: 'Search' })}${code(pattern ?? '')}`
    case 'create_directory':
      return `${t('ide.tool.createDir', undefined, { defaultValue: 'Create dir' })}${code(basename(path))}`
    case 'rename_file':
      return `${t('ide.tool.rename', undefined, { defaultValue: 'Rename' })}${code(basename(str(inp.old_path)))}`
    case 'delete_file':
      return `${t('ide.tool.delete', undefined, { defaultValue: 'Delete' })}${code(basename(path))}`
    case 'find_files':
      return `${t('ide.tool.find', undefined, { defaultValue: 'Find' })}${code(pattern ?? '')}`
    case 'load_skill':
      return `${t('ide.tool.loadSkill', undefined, { defaultValue: 'Load skill' })}${code(str(inp.name) ?? '')}`
    case 'find_package': {
      const query = str(inp.query) ?? str(inp.category)
      return `${t('ide.tool.findPackage', undefined, { defaultValue: 'Find package' })}${code(query ?? '')}`
    }
    case 'read_molecule_doc': {
      const pkg = str(inp.name)
        ?.trim()
        .replace(/^@molecule\//, '')
      return `${t('ide.tool.readDocs', undefined, { defaultValue: 'Read docs' })}${code(pkg ? `@molecule/${pkg}` : '')}`
    }
    case 'web_fetch': {
      try {
        return t(
          'ide.tool.fetchHost',
          { host: new URL(url ?? '').hostname },
          {
            defaultValue: 'Fetch {{host}}',
          },
        )
      } catch (_error) {
        // URL parsing failed (malformed/empty URL) — fall back to raw URL string, safe to ignore.
        return t('ide.tool.fetchHost', { host: url ?? '' }, { defaultValue: 'Fetch {{host}}' })
      }
    }
    case 'exec_command': {
      // A detached command has no result to show here — the card would read as
      // finished the moment it started. Say which it is.
      // The executor's own one-line reason, when it gave one, says more than the raw
      // command (which the expanded card shows in full) — model-authored data, shown
      // as is; only the "(background)" suffix around it is our text. Backticks are
      // label markup.
      const why = str(inp.description)?.replace(/`/g, "'")
      if (why) {
        const reason = truncate(why, 90)
        return inp.run_in_background === true
          ? t(
              'ide.tool.descriptionBackground',
              { description: reason },
              {
                defaultValue: '{{description}} (background)',
              },
            )
          : reason
      }
      return inp.run_in_background === true
        ? `${t('ide.tool.bashBackground', undefined, { defaultValue: 'Bash (background)' })}${code(truncate(cmd ?? ''))}`
        : `${t('ide.tool.bash', undefined, { defaultValue: 'Bash' })}${code(truncate(cmd ?? ''))}`
    }
    case 'sandbox_fetch': {
      // The interesting part is WHICH endpoint (usually one the model just built) —
      // show method + protocol-stripped URL, e.g. "GET `localhost:4000/api/todos`".
      const method = (str(inp.method) ?? 'GET').toUpperCase()
      const compact = (url ?? '').replace(/^https?:\/\//, '').replace(/\/$/, '')
      return `${method}${code(truncate(compact))}`
    }
    case 'send_api_request': {
      const method = (str(inp.method) ?? 'GET').toUpperCase()
      return `${method}${code(truncate(path ?? ''))}`
    }
    case 'list_api_routes':
      return `${t('ide.tool.list', undefined, { defaultValue: 'List' })}${code('API routes')}`
    case 'check': {
      // `check` runs typecheck, lint, and build (often called with `{}`). Spell out
      // what is being checked so the card never renders as a vague bare "Check".
      const steps = Array.isArray(inp.steps)
        ? inp.steps.filter((s): s is string => typeof s === 'string' && s.trim() !== '')
        : []
      const workspace = str(inp.workspace)?.trim()
      const scope = steps.length > 0 ? steps.join(', ') : 'typecheck, lint, build'
      const detail = workspace ? `${workspace}: ${scope}` : scope
      return `${t('ide.tests.run', undefined, { defaultValue: 'Run' })}${code(detail)}`
    }
    case 'run_tests': {
      const files = Array.isArray(inp.files)
        ? inp.files.filter((f): f is string => typeof f === 'string' && f.trim() !== '')
        : []
      if (files.length > 0) {
        const named = files
          .slice(0, MAX_LABEL_FILES)
          .map((f) => code(basename(f)).trim())
          .filter(Boolean)
        const more = files.length - named.length
        return `${t('ide.tests.run', undefined, { defaultValue: 'Run' })}${named.length ? ` ${named.join(', ')}` : ''}${more > 0 ? ` ${t('ide.tool.readMore', { count: more }, { defaultValue: '+{{count}} more' })}` : ''}`
      }
      const kind = str(inp.kind)?.trim()
      return `${t('ide.tests.run', undefined, { defaultValue: 'Run' })}${code(kind ? `${kind} tests` : 'tests')}`
    }
    case 'navigate_preview':
      return `${t('ide.tool.goTo', undefined, { defaultValue: 'Go to' })}${code(str(inp.path) ?? '')}`
    case 'open_file':
      return `${t('ide.tool.open', undefined, { defaultValue: 'Open' })}${code(basename(path))}`
    case 'reload_preview':
      return t('ide.tool.reloadPreview', undefined, { defaultValue: 'Reload preview' })
    case 'restart_preview':
      return inp.restart === true
        ? t('ide.tool.restartPreviewServers', undefined, {
            defaultValue: 'Restart preview servers',
          })
        : t('ide.tool.startPreviewServers', undefined, { defaultValue: 'Start preview servers' })
    case 'read_preview_ui':
      return t('ide.tool.inspectPreview', undefined, { defaultValue: 'Inspect preview' })
    case 'interact_preview': {
      // Target priority mirrors the tool's own: molId is canonical, text is the
      // visible name (usually the most readable), selector is the last resort.
      // Deliberately NEVER show `value` — fill routinely types credentials.
      const target = str(inp.text) ?? str(inp.molId) ?? str(inp.selector) ?? ''
      const verb = {
        click: t('ide.tool.click', undefined, { defaultValue: 'Click' }),
        fill: t('ide.tool.fill', undefined, { defaultValue: 'Fill' }),
        select: t('ide.tool.select', undefined, { defaultValue: 'Select' }),
        waitFor: t('ide.tool.waitFor', undefined, { defaultValue: 'Wait for' }),
      }[str(inp.action) ?? '']
      return verb
        ? `${verb}${code(truncate(target, 40))}`
        : `${t('ide.tool.interact', undefined, { defaultValue: 'Interact' })}${code(truncate(target, 40))}`
    }
    case 'get_ide_state':
      return t('ide.tool.checkIdeStatus', undefined, { defaultValue: 'Check IDE status' })
    case 'read_logs': {
      const source = str(inp.source) ?? ''
      const filter = str(inp.filter) ?? ''
      const which =
        source && source !== 'all'
          ? t('ide.tool.readSourceLogs', { source }, { defaultValue: 'Read {{source}} logs' })
          : t('ide.tool.readLogs', undefined, { defaultValue: 'Read logs' })
      return `${which}${code(truncate(filter, 30))}`
    }
    case 'find_example':
      return `${t('ide.tool.findExample', undefined, { defaultValue: 'Find example' })}${code(truncate(str(inp.query) ?? '', 40))}`
    case 'save_script':
      return `${t('ide.tool.saveScript', undefined, { defaultValue: 'Save script' })}${code(str(inp.name) ?? '')}`
    case 'request_repo_import':
      return t('ide.tool.importRepository', undefined, { defaultValue: 'Import repository' })
    case 'web_search':
      return `${t('ide.tool.searchWeb', undefined, { defaultValue: 'Search web' })}${code(truncate(str(inp.query) ?? '', 40))}`
    case 'save_plan': {
      const planName = str(inp.name) ?? ''
      // Same split-safety as {@link code} above: the name is interpolated into
      // the label's backtick markup directly, so a backtick in it must be
      // substituted here too.
      return planName
        ? t(
            'ide.tool.savePlanNamed',
            { name: planName.replace(/`/g, "'") },
            {
              defaultValue: 'Save plan `{{name}}`',
            },
          )
        : t('ide.tool.savePlan', undefined, { defaultValue: 'Save plan' })
    }
    case 'set_mode': {
      const targetMode = str(inp.mode) ?? ''
      return targetMode
        ? t(
            'ide.tool.switchToMode',
            { mode: targetMode },
            {
              defaultValue: 'Switch to {{mode}} mode',
            },
          )
        : t('ide.tool.switchMode', undefined, { defaultValue: 'Switch mode' })
    }
    case 'ask_user':
      return (
        normalizeAskUserInput(inp).question ||
        t('ide.tool.question', undefined, { defaultValue: 'Question' })
      )
    case 'spawn_agent': {
      const kind = str(inp.type) ?? ''
      const model = str(inp.model)
      if (kind === 'judge')
        return model
          ? t(
              'ide.tool.subagentJudgeOn',
              { model },
              {
                defaultValue: 'Subagent — acceptance judge on {{model}}',
              },
            )
          : t('ide.tool.subagentJudge', undefined, {
              defaultValue: 'Subagent — acceptance judge',
            })
      if (kind === 'build')
        return model
          ? t(
              'ide.tool.subagentBuildOn',
              { model },
              { defaultValue: 'Subagent — build on {{model}}' },
            )
          : t('ide.tool.subagentBuild', undefined, { defaultValue: 'Subagent — build' })
      return model
        ? t(
            'ide.tool.subagentResearchOn',
            { model },
            {
              defaultValue: 'Subagent — research on {{model}}',
            },
          )
        : t('ide.tool.subagentResearch', undefined, { defaultValue: 'Subagent — research' })
    }
    case 'wait_for_task': {
      // `command` is not part of the tool's input: the card fills it in from the
      // exec_command that started the task, so the row says what is being waited on.
      const command = str(inp.command)
      return command
        ? `${t('ide.tool.waitFor', undefined, { defaultValue: 'Wait for' })}${code(truncate(command, 80))}`
        : `${t('ide.tool.waitForTask', undefined, { defaultValue: 'Wait for background task' })}${code(truncate(str(inp.taskId) ?? ''))}`
    }
    case 'list_sessions':
      return t('ide.tool.listSessions', undefined, {
        defaultValue: 'Other sessions on this project',
      })
    case 'send_session_message':
      return `${t('ide.tool.sendSessionMessage', undefined, { defaultValue: 'Message another session' })}${code(truncate(str(inp.message) ?? ''))}`
    case 'update_task_list': {
      const rows = normalizeTaskListInput(inp)
      return rows.length > 0
        ? t(
            'ide.tool.workingPlanTasks',
            { count: rows.length },
            {
              defaultValue: 'Working plan — {{count}} tasks',
            },
          )
        : t('ide.tool.workingPlan', undefined, { defaultValue: 'Working plan' })
    }
    default: {
      const label = name.replace(/_/g, ' ')
      // Salient-argument fallback for tools without an explicit case: nearly every
      // tool has ONE short string input that carries its intent — show the first
      // one present so a new tool never renders as a bare name. Never dump JSON.
      const salient = [path, url, inp.query, inp.name, pattern, cmd, inp.source, inp.text].find(
        (v): v is string => typeof v === 'string' && v.trim() !== '',
      )
      return (
        label.charAt(0).toUpperCase() + label.slice(1) + code(salient ? truncate(salient, 40) : '')
      )
    }
  }
}

/**
 * Whether a tool result says the PERSON skipped this call.
 *
 * It is the honest third outcome, and it has to be recognisable on sight:
 * a skipped call did not fail (nothing went wrong) and it did not succeed
 * (the work never happened). Reading it as either one is the lie this
 * predicate exists to prevent — so the summary word, the status dot, and the
 * card's error handling all ask here rather than each deciding for themselves.
 *
 * @param output - The raw tool output payload.
 * @returns True when the call was skipped by the user.
 */
export function isSkippedByUser(output: unknown): boolean {
  if (typeof output !== 'object' || output === null) return false
  return (output as { status?: unknown }).status === 'skipped_by_user'
}

/**
 * Whether a tool result says a server restart cut this call off mid-run.
 *
 * Like a skip, it is neither a success nor a failure: whether the call took
 * effect is unknown. The summary, the status dot and the card body all ask
 * here so none of them shows it as "done".
 *
 * @param output - The raw tool output payload.
 * @returns True when the call was interrupted by a restart.
 */
export function isInterruptedByRestart(output: unknown): boolean {
  if (typeof output !== 'object' || output === null) return false
  return (output as { status?: unknown }).status === 'interrupted_by_restart'
}

/**
 * The sentence a card shows for a call a restart interrupted.
 *
 * @param t - The caller's translate function (React passes `useTranslation()`'s `t`).
 * @returns The localized sentence.
 */
export function interruptedByRestartLine(t: TranslateFunction): string {
  return t('ide.toolCall.interruptedByRestart', undefined, {
    defaultValue: 'This step was interrupted by a restart; its effect is unknown.',
  })
}

/** Report openings the server writes when a subagent run did not finish. */
const SUBAGENT_FAILURE_REPORT = /^Subagent (failed|aborted|stopped)\b/

/** Text that is a transport/runtime error, not a sentence written for a person. */
const RAW_ERROR_TEXT = /^\s*[A-Za-z]*Error\b|fetch failed|\bE[A-Z]{3,}\b|\n\s+at\s/

/**
 * The one line a subagent card shows when the run failed, or '' when it did not.
 *
 * The server's `error` is already a plain sentence and is shown as is; raw
 * error text (`Error: fetch failed`) and a failure with no `error` at all
 * get the translated fallback instead.
 *
 * @param t - The caller's translate function (React passes `useTranslation()`'s `t`).
 * @param error - The result's `error` field.
 * @param report - The result's `report` field (model-facing).
 * @returns The line to show, or '' for a run that did not fail.
 */
export function subagentErrorLine(t: TranslateFunction, error: unknown, report: string): string {
  const fallback = (): string =>
    t('ide.chat.subagent.failedFallback', undefined, {
      defaultValue: 'This subagent stopped before it finished.',
    })
  if (typeof error === 'string') {
    if (error.trim()) return RAW_ERROR_TEXT.test(error) ? fallback() : error.trim()
  } else if (error != null && error !== false) {
    return fallback()
  }
  return SUBAGENT_FAILURE_REPORT.test(report) ? fallback() : ''
}

/**
 * One-line result summary shown beneath the label.
 * @param t - The caller's translate function (React passes `useTranslation()`'s `t`).
 * @param name - The tool name.
 * @param output - The raw tool output payload.
 * @param status - The execution status (pending, running, done, error).
 * @returns A brief summary string describing the result.
 */
export function toolSummary(
  t: TranslateFunction,
  name: string,
  output: ToolOutput,
  status: string,
): string {
  if (status === 'pending') return ''
  if (status === 'running')
    return t('ide.toolCall.statusRunning', undefined, { defaultValue: 'Running…' })
  // Checked BEFORE every per-tool branch: a skipped `exec_command` carries no
  // exit code and a skipped `write_file` no diff, so the branches below would
  // fall through to the empty summary that means "it worked".
  if (isSkippedByUser(output))
    return t('ide.toolCall.statusSkipped', undefined, { defaultValue: 'Skipped' })
  if (isInterruptedByRestart(output))
    return t('ide.toolCall.statusInterrupted', undefined, { defaultValue: 'Interrupted' })

  const out = output as Inp | undefined
  const hasError = typeof out === 'object' && out !== null && 'error' in out

  if (hasError) {
    const outStatus = str((out as { status?: unknown }).status)?.toLowerCase()
    if (outStatus === 'failed') {
      return t('ide.toolCall.statusFailed', undefined, { defaultValue: 'Failed' })
    }
    // Match against the headline (first line) only so multi-line startup logs
    // containing incidental notes like ".env not found. Continuing without it."
    // never misclassify a failed deploy or command as "Not found".
    const msg = (str((out as { error: unknown }).error) ?? '').toLowerCase()
    const headline = msg.split('\n')[0] ?? ''
    if (headline.includes('not found') || headline.includes('no such file'))
      return t('ide.toolCall.statusNotFound', undefined, { defaultValue: 'Not found' })
    if (headline.includes('permission') || headline.includes('access denied'))
      return t('ide.toolCall.statusPermissionDenied', undefined, {
        defaultValue: 'Permission denied',
      })
    return t('ide.toolCall.statusFailed', undefined, { defaultValue: 'Failed' })
  }

  switch (name) {
    case 'write_file': {
      const diff = (out as { diff?: { type: string; linesAdded: number; linesRemoved: number } })
        ?.diff
      if (!diff) return ''
      if (diff.type === 'unchanged')
        return t('ide.toolCall.statusUnchanged', undefined, { defaultValue: 'Unchanged' })
      return ''
    }
    case 'edit_file':
      return ''
    case 'list_files': {
      const entries = (out as { entries?: unknown[] })?.entries
      return entries != null
        ? t(
            'ide.toolCall.entryCount',
            { count: entries.length },
            {
              defaultValue: '{{count}} entries',
            },
          )
        : ''
    }
    case 'read_file':
      return ''
    case 'search_files': {
      const matches = (out as { matches?: unknown[] })?.matches
      return matches != null
        ? t(
            'ide.toolCall.matchCount',
            { count: matches.length },
            {
              defaultValue: '{{count}} matches',
            },
          )
        : ''
    }
    case 'find_files': {
      const files = (out as { files?: unknown[] })?.files
      return files != null
        ? t(
            'ide.toolCall.fileCount',
            { count: files.length },
            {
              defaultValue: '{{count}} files',
            },
          )
        : ''
    }
    case 'create_directory':
      return ''
    case 'rename_file':
      return ''
    case 'delete_file':
      return ''
    case 'web_fetch':
    case 'sandbox_fetch':
    case 'send_api_request': {
      const status_ = (out as { status?: number })?.status
      if (status_ == null) return ''
      if (status_ >= 200 && status_ < 300) return ''
      if (status_ === 404)
        return t('ide.toolCall.statusNotFound', undefined, { defaultValue: 'Not found' })
      if (status_ >= 400 && status_ < 500)
        return t('ide.toolCall.statusFailed', undefined, { defaultValue: 'Failed' })
      if (status_ >= 500)
        return t('ide.toolCall.statusServerError', undefined, { defaultValue: 'Server error' })
      return ''
    }
    case 'check': {
      const checkOut = out as { ok?: boolean; report?: unknown } | undefined
      const report = typeof checkOut?.report === 'string' ? checkOut.report : ''
      const passedMatch = report.match(/\b(\d+)\s+passed\b/i)
      const failedMatch = report.match(/\b(\d+)\s+failed\b/i)
      if (checkOut?.ok === false) {
        const failCount = failedMatch ? Number(failedMatch[1]) : 0
        return failCount > 0
          ? t('ide.tests.failedCount', { count: failCount }, { defaultValue: '{{count}} failed' })
          : t('ide.toolCall.statusFailed', undefined, { defaultValue: 'Failed' })
      }
      if (checkOut?.ok === true) {
        const passCount = passedMatch ? Number(passedMatch[1]) : 0
        return passCount > 0
          ? t('ide.tests.passedCount', { count: passCount }, { defaultValue: '{{count}} passed' })
          : t('ide.chat.verificationPassed', undefined, { defaultValue: 'Checks passed' })
      }
      return ''
    }
    case 'run_tests': {
      const testOut = out as
        | { passed?: number; failed?: number; totals?: { passed?: number; failed?: number } }
        | undefined
      const failed = testOut?.totals?.failed ?? testOut?.failed ?? 0
      const passed = testOut?.totals?.passed ?? testOut?.passed ?? 0
      if (failed > 0) {
        return t('ide.tests.failedCount', { count: failed }, { defaultValue: '{{count}} failed' })
      }
      if (passed > 0) {
        return t('ide.tests.passedCount', { count: passed }, { defaultValue: '{{count}} passed' })
      }
      return ''
    }
    case 'navigate_preview':
    case 'interact_preview': {
      // The snapshot's url is where the app actually landed — an auth-guard
      // redirect is exactly what the user wants to see at a glance.
      const landed = (out as { url?: string })?.url
      if (typeof landed !== 'string' || !landed) return ''
      try {
        const u = new URL(landed)
        return u.pathname + u.search
      } catch (_error) {
        // Not an absolute URL (already a path or malformed) — show it as-is.
        return landed
      }
    }
    case 'exec_command': {
      // The handle a background command returns is not an outcome: the command
      // is still running, and the strip above the composer owns its real status.
      if ((out as { taskId?: unknown })?.taskId != null) {
        return t('ide.toolCall.startedInBackground', undefined, {
          defaultValue: 'Running in the background',
        })
      }
      const exitCode = (out as { exitCode?: number })?.exitCode
      return exitCode != null && exitCode !== 0
        ? t('ide.toolCall.statusFailed', undefined, { defaultValue: 'Failed' })
        : ''
    }
    case 'wait_for_task': {
      const w = out as { exitCode?: number; status?: string } | undefined
      if (w?.status === 'running')
        return t('ide.toolCall.stillRunning', undefined, { defaultValue: 'Still running' })
      if (w?.exitCode != null && w.exitCode !== 0)
        return t('ide.toolCall.statusFailed', undefined, { defaultValue: 'Failed' })
      return ''
    }
    case 'list_sessions': {
      const sessions = (out as { sessions?: unknown[] })?.sessions
      if (!Array.isArray(sessions)) return ''
      return sessions.length === 0
        ? t('ide.toolCall.onlySession', undefined, { defaultValue: 'Only this one' })
        : t(
            'ide.toolCall.sessionCount',
            { count: sessions.length },
            { defaultValue: '{{count}} other sessions' },
          )
    }
    case 'send_session_message': {
      const to = (out as { to?: unknown })?.to
      return typeof to === 'string'
        ? t('ide.toolCall.sentTo', { to }, { defaultValue: 'Sent to {{to}}' })
        : ''
    }
    case 'find_package': {
      const found = (out as { found?: number })?.found
      if (found == null) return ''
      if (found === 0) return t('ide.toolCall.noMatches', undefined, { defaultValue: 'No matches' })
      return t(
        'ide.toolCall.packageCount',
        { count: found },
        { defaultValue: '{{count}} packages' },
      )
    }
    case 'ask_user': {
      if (typeof out === 'string') return out
      const askOut = out as { status?: string } | undefined
      if (askOut?.status === 'awaiting_response') return ''
      return ''
    }
    default:
      return ''
  }
}

/**
 * The keys a model reaches for when it ignores a `string` schema and hands back an
 * option object instead (`{ label }`, `{ value }`, `{ title }`, `{ text }`, `{ name }`).
 * Ordered by how likely each is to hold the human-readable text.
 */
const OPTION_TEXT_KEYS = ['label', 'text', 'title', 'value', 'name', 'option'] as const

/**
 * Coerce one model-authored value into a plain string safe to render as a React child.
 *
 * Tool input is authored by an LLM, not by us: a schema saying `type: 'string'` is a
 * request, never a guarantee. A non-string reaching JSX throws React error #31 and —
 * because the throw happens during render — takes down the whole app, not just the card.
 *
 * @param value - The raw value from the tool input.
 * @returns The best human-readable string, or `''` when there is nothing to show.
 */
function coerceToText(value: unknown): string {
  if (typeof value === 'string') {
    // Weak models also send option OBJECTS pre-serialized as strings —
    // observed live 2026-08-15: options: ['{"key": "build-new", "label":
    // "Build a new app"}'] rendered its raw JSON as the button label. A string
    // that parses to an object/array gets the same key-extraction treatment as
    // a real object; any other string renders untouched.
    const trimmed = value.trim()
    if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
      const tryParse = (candidate: string): unknown => {
        try {
          const parsed: unknown = JSON.parse(candidate)
          return parsed !== null && typeof parsed === 'object' ? parsed : null
        } catch (_error) {
          // Not parseable — the caller falls through to the next recovery step.
          return null
        }
      }
      const textKeyOf = (obj: unknown): string | null => {
        if (obj === null || typeof obj !== 'object' || Array.isArray(obj)) return null
        const record = obj as Record<string, unknown>
        for (const key of OPTION_TEXT_KEYS) {
          const candidate = record[key]
          if (typeof candidate === 'string' && candidate.trim() !== '') return candidate
        }
        return null
      }
      // The model also emits MANGLED pseudo-JSON with mixed escaping — observed
      // live: '{"key": "dev\\", \\"label\\": \\"I\'m a developer…"}'. That
      // string PARSES as valid JSON into a label-less object (the stray \\"
      // swallows the rest into the first value), so a direct parse alone is not
      // enough: prefer whichever parse (direct, or with the stray escapes
      // collapsed) actually yields a recognised text key.
      const direct = tryParse(trimmed)
      const directText = textKeyOf(direct)
      if (directText) return directText
      const unescaped = tryParse(trimmed.replace(/\\"/g, '"'))
      const unescapedText = textKeyOf(unescaped)
      if (unescapedText) return unescapedText
      // Last resort for un-parseable wreckage: pull a text key out with a
      // regex — better a recovered label than raw pseudo-JSON as a caption.
      for (const key of OPTION_TEXT_KEYS) {
        const m = trimmed.match(
          new RegExp(`\\\\?"${key}\\\\?"\\s*:\\s*\\\\?"((?:[^"\\\\]|\\\\.)*)`),
        )
        if (m?.[1]) return m[1].replace(/\\"/g, '"').replace(/\\$/, '')
      }
      // A well-formed object/array with no text key (or an array): recurse into
      // the generic coercion so arrays flatten and objects stringify once.
      if (direct) return coerceToText(direct)
    }
    return value
  }
  if (value == null) return ''
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  if (Array.isArray(value)) return value.map(coerceToText).filter(Boolean).join(' ')
  if (typeof value === 'object') {
    const record = value as Record<string, unknown>
    for (const key of OPTION_TEXT_KEYS) {
      const candidate = record[key]
      if (typeof candidate === 'string' && candidate.trim() !== '') return candidate
    }
    // No recognisable text key — show the JSON rather than dropping the option
    // silently, so the user can still pick it and we can see what the model sent.
    try {
      return JSON.stringify(value)
    } catch (_error) {
      // Circular structure — nothing renderable is recoverable from it.
      return ''
    }
  }
  return ''
}

/** A single `ask_user` option after coercion — label is always safe as a React child. */
export interface AskUserOption {
  /** The clickable answer text — also the string sent back as the response. */
  label: string
  /** One-line explanation rendered under the label (rich options only). */
  description?: string
  /** Markdown artifact shown side-by-side for comparing options (rich options only). */
  preview?: string
}

/** The `ask_user` tool input, after coercion — every field safe to render. */
export interface AskUserInput {
  /** The question text (markdown). */
  question: string
  /** Clickable answers; a plain string or a rich { label, description?, preview? }. */
  options: AskUserOption[]
  /** Checkboxes — several options may be chosen at once. */
  multiSelect: boolean
  /** Whether the free-text box is offered. `undefined` means "model didn't say" (defaults on). */
  allowFreeText: boolean | undefined
  /** Optional hint shown under the options. */
  hint: string
  /** Present only on the plan-approval card — renders the rich review layout. */
  planReview: AskUserPlanReview | undefined
}

/** Plan-review metadata carried by the plan-approval ask_user card. */
export interface AskUserPlanReview {
  /** Plan file path relative to the workspace (clickable in the card). */
  path: string | null
  /** The plan's display name, when the model gave one. */
  name: string | null
  /** Total checklist steps in the plan. */
  steps: number
  /** First few checklist step texts, for the in-card preview. */
  preview: string[]
  /**
   * True when approving the plan lets the platform publish the app itself (it
   * publishes once and runs the test suite on the live app) — the card says so
   * under the step count, so approval is informed. Absent/falsy = not stated.
   */
  goesLive?: boolean
}

/** Coerce the plan-approval card's `planReview` payload (hostile-safe). */
function normalizePlanReview(raw: unknown): AskUserPlanReview | undefined {
  if (raw == null || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const record = raw as Record<string, unknown>
  const path = typeof record.path === 'string' && record.path.trim() ? record.path : null
  const name = typeof record.name === 'string' && record.name.trim() ? record.name : null
  const steps = Number.isFinite(Number(record.steps)) ? Math.max(0, Number(record.steps)) : 0
  const preview = Array.isArray(record.preview)
    ? record.preview
        .map((line) => coerceToText(line).slice(0, 160))
        .filter((line) => line.trim() !== '')
        .slice(0, 8)
    : []
  if (!path && !name && steps === 0) return undefined
  // goesLive is a declared optional boolean; a model sending junk (a string, a
  // number) degrades to "not stated" rather than leaking into the card.
  const goesLive = record.goesLive === true ? true : undefined
  return { path, name, steps, preview, goesLive }
}

/**
 * Normalize one raw option (string or object) into an `AskUserOption`.
 *
 * The object form is the schema-sanctioned rich option, but the same recovery
 * rules as `coerceToText` apply — a malformed object without a `label` still
 * yields SOMETHING clickable (via the known text keys, or the JSON dump) rather
 * than being dropped, so the user is never left with fewer answers than the
 * model meant to offer.
 */
function normalizeAskUserOption(raw: unknown): AskUserOption | null {
  if (raw != null && typeof raw === 'object' && !Array.isArray(raw)) {
    const record = raw as Record<string, unknown>
    const label = coerceToText(record.label).trim()
      ? coerceToText(record.label)
      : coerceToText(record)
    if (!label.trim()) return null
    return {
      label,
      description: coerceToText(record.description).trim()
        ? coerceToText(record.description)
        : undefined,
      preview: coerceToText(record.preview).trim() ? coerceToText(record.preview) : undefined,
    }
  }
  const label = coerceToText(raw)
  return label.trim() ? { label } : null
}

/**
 * Normalize raw `ask_user` tool input into renderable strings.
 *
 * The model is told `options` is a list of strings or `{ label, description?,
 * preview? }` objects, and weaker models routinely send stranger shapes —
 * `[{ label, value }]`, nested arrays, quote-escaped pseudo-JSON. Rendering one
 * of those directly is React error #31, which crashes the entire IDE at the
 * moment the user submits their first prompt. Everything the card renders goes
 * through here.
 *
 * @param input - The raw tool input, straight off the model.
 * @returns The same fields, coerced so each is safe as a React child.
 */
export function normalizeAskUserInput(input: unknown): AskUserInput {
  const raw = (input ?? {}) as Inp
  const rawOptions = Array.isArray(raw.options) ? raw.options : []
  return {
    question: coerceToText(raw.question),
    options: rawOptions
      .map(normalizeAskUserOption)
      .filter((option): option is AskUserOption => option !== null),
    multiSelect: typeof raw.multiSelect === 'boolean' ? raw.multiSelect : false,
    allowFreeText: typeof raw.allowFreeText === 'boolean' ? raw.allowFreeText : undefined,
    hint: coerceToText(raw.hint),
    planReview: normalizePlanReview(raw.planReview),
  }
}

/** One row of an `update_task_list` call, after coercion — safe to render. */
export interface TaskListRow {
  content: string
  status: 'pending' | 'in_progress' | 'completed'
  priority?: 'high' | 'medium' | 'low'
}

const TASK_LIST_KEYS = ['todos', 'tasks', 'items', 'steps'] as const
const TASK_CONTENT_KEYS = [
  'content',
  'text',
  'title',
  'task',
  'label',
  'description',
  'name',
] as const
const TASK_COMPLETED_STATUSES = new Set([
  'completed',
  'complete',
  'done',
  'finished',
  'checked',
  'passed',
  'x',
])
const TASK_IN_PROGRESS_STATUSES = new Set([
  'in_progress',
  'in-progress',
  'in progress',
  'inprogress',
  'active',
  'working',
  'running',
  'started',
  'current',
  'doing',
])

/**
 * Coerce a model-supplied status (or boolean done/completed flag) into the
 * canonical row status, degrading unknown values safely to `'pending'`.
 *
 * @param record - One raw checklist row.
 * @returns The canonical status.
 */
function normalizeTaskListRowStatus(record: Record<string, unknown>): TaskListRow['status'] {
  if (typeof record.status === 'string') {
    const folded = record.status.trim().toLowerCase()
    if (TASK_COMPLETED_STATUSES.has(folded)) return 'completed'
    if (TASK_IN_PROGRESS_STATUSES.has(folded)) return 'in_progress'
    return 'pending'
  }
  if (record.completed === true || record.done === true || record.checked === true) {
    return 'completed'
  }
  return 'pending'
}

/**
 * Coerce raw `update_task_list` input into renderable rows. The input comes
 * straight off the model — every field is degraded to a safe default rather
 * than rendered raw (same contract as `normalizeAskUserInput`).
 *
 * @param input - The raw tool input.
 * @returns The rows worth rendering; empty when the model sent nothing usable.
 */
export function normalizeTaskListInput(input: unknown): TaskListRow[] {
  if (input == null || typeof input !== 'object') return []
  let rawList: unknown[] | null = Array.isArray(input) ? input : null
  if (!rawList) {
    const raw = input as Record<string, unknown>
    for (const key of TASK_LIST_KEYS) {
      if (Array.isArray(raw[key])) {
        rawList = raw[key] as unknown[]
        break
      }
    }
  }
  if (!rawList) return []
  const rows: TaskListRow[] = []
  for (const entry of rawList.slice(0, 100)) {
    if (entry == null || typeof entry !== 'object' || Array.isArray(entry)) continue
    const record = entry as Record<string, unknown>
    let content = ''
    for (const key of TASK_CONTENT_KEYS) {
      const candidate = coerceToText(record[key])
      if (candidate.trim()) {
        content = candidate.trim()
        break
      }
    }
    if (!content) continue
    const status = normalizeTaskListRowStatus(record)
    const rawPriority =
      typeof record.priority === 'string' ? record.priority.trim().toLowerCase() : ''
    const priority =
      rawPriority === 'high' || rawPriority === 'medium' || rawPriority === 'low'
        ? (rawPriority as TaskListRow['priority'])
        : undefined
    rows.push({ content: content.slice(0, 200), status, priority })
  }
  return rows
}

/** Minimal tool-call shape scanned by {@link latestPlanFromMessages}. */
export interface TaskListMessageLike {
  toolCalls?: ReadonlyArray<{
    name?: string
    input?: unknown
    output?: unknown
    status?: string
  }>
}

/**
 * Whether a tool call returned an error (and should not overwrite a valid plan).
 *
 * @param call - One tool call from the transcript.
 * @returns True when the call failed.
 */
function isErroredTaskListCall(call: { output?: unknown; status?: string }): boolean {
  if (call.status === 'error') return true
  return (
    call.output != null &&
    typeof call.output === 'object' &&
    'error' in (call.output as Record<string, unknown>) &&
    Boolean((call.output as Record<string, unknown>).error)
  )
}

/**
 * The latest non-errored `update_task_list` call in a transcript.
 *
 * @param messages - The transcript's messages (only their tool calls are read).
 * @returns The latest task list, or an empty list when there is none.
 */
export function latestPlanFromMessages(
  messages: ReadonlyArray<TaskListMessageLike>,
): TaskListRow[] {
  for (let m = messages.length - 1; m >= 0; m--) {
    const calls = messages[m]?.toolCalls ?? []
    for (let c = calls.length - 1; c >= 0; c--) {
      const call = calls[c]
      if (!call || call.name !== 'update_task_list') continue
      if (isErroredTaskListCall(call)) continue
      const rows = normalizeTaskListInput(call.input)
      if (rows.length > 0) return rows
    }
  }
  return []
}

/**
 * Resolve the active working checklist for the IDE's Plan chip: prefer the
 * server's authoritative `taskList` (which carries plan-approval seeds,
 * plan-file checkbox syncs, and turn-end auto-completions), falling back to the
 * latest non-errored `update_task_list` tool call in `messages` for older servers.
 *
 * @param serverTaskList - Conversation-level checklist from `useChat().taskList`.
 * @param messages - Transcript messages.
 * @returns The normalized checklist rows to render.
 */
export function resolveWorkingPlan(
  serverTaskList: ReadonlyArray<unknown> | null | undefined,
  messages: ReadonlyArray<TaskListMessageLike>,
): TaskListRow[] {
  if (Array.isArray(serverTaskList) && serverTaskList.length > 0) {
    const normalized = normalizeTaskListInput(serverTaskList)
    if (normalized.length > 0) return normalized
  }
  return latestPlanFromMessages(messages)
}

/** A parsed judge-subagent verdict. */
export interface JudgeVerdict {
  verdict: 'PASS' | 'FAIL'
  /** Concrete failure lines (the `- one line per failure` block under ISSUES:). */
  issues: string[]
  /** The report with the verdict scaffold stripped, for the expandable body. */
  rest: string
}

/**
 * Parse a judge subagent's report into a structured verdict.
 *
 * The judge system prompt fixes the shape (`VERDICT: PASS|FAIL` then optional
 * `ISSUES:` bullets then per-criterion evidence), but the model is the author —
 * parse defensively (case-insensitive, leading whitespace tolerated) and return
 * `null` when no verdict line is present so the card renders the plain report.
 *
 * @param report - The judge subagent's final report text.
 * @returns The structured verdict, or null when the report carries none.
 */
export function parseJudgeVerdict(report: string): JudgeVerdict | null {
  const verdictMatch = report.match(/^\s*VERDICT:\s*(PASS|FAIL)\b/im)
  if (!verdictMatch) return null
  const verdict = verdictMatch[1].toUpperCase() as 'PASS' | 'FAIL'
  const withoutVerdict = report
    .slice(verdictMatch.index! + verdictMatch[0].length)
    .replace(/^\s*VERDICT:\s*(?:PASS|FAIL)\b.*$/im, '')
  // The block ends at a blank line, at the next heading (a line opening with a
  // capital, e.g. `EVIDENCE:`), or at the end of the report — NOT at a bullet.
  // The judge writes one `- ` bullet PER failure, so treating a bullet as the
  // block's end kept only the first failure and dropped the rest from the
  // card's `issues` list (the report body still carried them). Sections after
  // ISSUES are separated by a blank line or a heading, so neither terminator
  // is lost by dropping that alternative.
  // The label is matched case-insensitively (a judge may write `issues:`), but
  // the block's END is matched in a SEPARATE, case-SENSITIVE pass: the `i` flag
  // that tolerates a lowercase label also widens `[A-Z]` to any letter, so a
  // single case-insensitive regex ended the block at the first line opening
  // with a lowercase letter — a plain (unbulleted) issue list kept only its
  // first line, the same "one failure out of many" bug the bullet fix removed.
  const issuesLabel = withoutVerdict.match(/ISSUES:\s*\n?/i)
  // A label at index 0 is legal, so "found" is the match itself, not a truthy index.
  const blockStart = issuesLabel?.index ?? 0
  const bodyStart = issuesLabel ? blockStart + issuesLabel[0].length : 0
  const body = issuesLabel ? withoutVerdict.slice(bodyStart) : ''
  const terminator = body.search(/\n\s*\n|\n[A-Z]/)
  const blockEnd = issuesLabel ? bodyStart + (terminator === -1 ? body.length : terminator) : 0
  const issues = (issuesLabel ? withoutVerdict.slice(bodyStart, blockEnd) : '')
    .split('\n')
    .map((line) => line.replace(/^\s*[-•*]\s*/, '').trim())
    .filter((line) => line.length > 0)
    .slice(0, 12)
  // The whole ISSUES block is scaffold, not report body: its bullet lines are
  // already the card's FAIL list, so leaving them here rendered every failure
  // TWICE — once in the verdict list and again at the top of the expandable
  // body (the previous replace stripped only the `ISSUES:` label). What is left
  // is the evidence the verdict was decided on.
  const scaffold = issuesLabel ? withoutVerdict.slice(blockStart, blockEnd) : ''
  const rest = (scaffold ? withoutVerdict.replace(scaffold, '') : withoutVerdict).trim()
  return { verdict, issues, rest }
}

/**
 * Largest LCS table the exact diff may build, in cells (old × new). A full table
 * for a whole-file edit — the shape an `edit_file` replacement takes when the
 * model rewrites a file whole — is thousands of lines per side, i.e. tens of
 * millions of cells: gigabytes of heap and seconds of frozen UI, on a path that
 * runs inside render (for every edit card in a reloaded transcript, not just the
 * live one). Above this cap the answer comes from {@link orderedCommonLines} —
 * a provable, order-respecting common subsequence in O(n log n); below it the
 * result is exact. 1 << 22 cells is a few milliseconds, and the two-row table
 * keeps memory at O(min(old, new)) — at most √(1 << 22) = 2048 numbers per row.
 */
const MAX_DIFF_CELLS = 1 << 22

/**
 * Longest common subsequence length of two line arrays, in bounded time and
 * memory: two rows of the recurrence instead of the whole table, and — once the
 * table would exceed {@link MAX_DIFF_CELLS} — the order-respecting lower bound
 * from {@link orderedCommonLines}.
 *
 * @param a - The first line array.
 * @param b - The second line array.
 * @returns The common subsequence length (a lower bound for the capped inputs).
 */
function lcsLength(a: readonly string[], b: readonly string[]): number {
  if (a.length === 0 || b.length === 0) return 0
  if (a.length * b.length > MAX_DIFF_CELLS) return orderedCommonLines(a, b)
  // The recurrence needs only the previous row, and a row is `cols` wide — so
  // the SHORTER array belongs on the `cols` axis, which bounds every row by
  // min(a, b) (≤ 2048 here, since min² ≤ a·b ≤ MAX_DIFF_CELLS) and is what the
  // memory claim above rests on. Putting the shorter array on the ROW axis
  // instead bounds the row COUNT and leaves each of the two rows sized by the
  // longer side — linear in a length the cell cap does not bound (a 1-line
  // against a 4-million-line side is inside the cap and allocated two
  // 4-million-slot arrays). Swapping the axes costs nothing: the recurrence is
  // symmetric, so the length it returns is the same either way.
  let rows = a
  let cols = b
  if (cols.length > rows.length) {
    rows = b
    cols = a
  }
  let previous = new Array<number>(cols.length + 1).fill(0)
  let current = new Array<number>(cols.length + 1).fill(0)
  for (let i = 1; i <= rows.length; i++) {
    const line = rows[i - 1]
    for (let j = 1; j <= cols.length; j++) {
      if (line === cols[j - 1]) {
        current[j] = previous[j - 1] + 1
      } else {
        const above = previous[j]
        const left = current[j - 1]
        current[j] = above >= left ? above : left
      }
    }
    const swap = previous
    previous = current
    current = swap
  }
  return previous[cols.length]
}

/**
 * How many lines the two arrays share IN ORDER, for inputs too large for the
 * exact table: the longest run of lines that appear in the same relative order
 * on both sides, found among the lines that occur exactly once in `a` (their
 * position is unambiguous) by reducing their `b` positions to a longest
 * strictly increasing run — the standard patience LIS, O(n log n).
 *
 * Order is the whole point. Counting the lines as a multiset (order thrown
 * away) is only an UPPER bound on the LCS, so it under-reports changes: a
 * 3000-line file whose two halves were swapped shares every line, and the
 * multiset count then reported the replacement as `+0 −0` — a card claiming a
 * real edit changed nothing. Every line counted here is a real in-order match,
 * so the answer is a LOWER bound on the LCS and the change count it feeds can
 * only ever be over-stated, never denied. (A shared line that repeats on the
 * left is skipped rather than paired arbitrarily, which makes the bound
 * conservative on those inputs; it is exact for the shapes that reach it here —
 * a wholesale rewrite, and a block move whose lines are distinct.)
 *
 * @param a - The first line array.
 * @param b - The second line array.
 * @returns A common subsequence length.
 */
function orderedCommonLines(a: readonly string[], b: readonly string[]): number {
  const occurrences = new Map<string, number>()
  for (const line of a) occurrences.set(line, (occurrences.get(line) ?? 0) + 1)
  const position = new Map<string, number>()
  a.forEach((line, index) => {
    if (occurrences.get(line) === 1) position.set(line, index)
  })
  // Patience: `tails[i]` is the smallest `b`-position that ends an increasing
  // run of length `i + 1`.
  const tails: number[] = []
  for (const line of b) {
    const at = position.get(line)
    if (at === undefined) continue
    let lo = 0
    let hi = tails.length
    while (lo < hi) {
      const mid = (lo + hi) >> 1
      if (tails[mid] < at) lo = mid + 1
      else hi = mid
    }
    tails[lo] = at
  }
  return tails.length
}

/**
 * Count truly added/removed lines between two line arrays using LCS.
 *
 * Bounded by construction, so a whole-file edit cannot allocate a quadratic
 * table here: the longest common prefix and suffix are trimmed first (exact —
 * those lines belong to every optimal diff, and on the usual small edit they
 * shrink the table to the edited span), and what is left is capped
 * (see {@link lcsLength}).
 *
 * @param oldLines - The original lines array.
 * @param modifiedLines - The modified lines array.
 * @returns An object with the number of added and removed lines.
 */
export function diffLineCount(
  oldLines: string[],
  newLines: string[],
): { added: number; removed: number } {
  const oldLength = oldLines.length
  const newLength = newLines.length
  const shared = Math.min(oldLength, newLength)
  // Longest common prefix / suffix. `suffix` is bounded by `shared - prefix`, so
  // the two trimmed runs can never overlap each other.
  let prefix = 0
  while (prefix < shared && oldLines[prefix] === newLines[prefix]) prefix++
  let suffix = 0
  while (
    suffix < shared - prefix &&
    oldLines[oldLength - 1 - suffix] === newLines[newLength - 1 - suffix]
  ) {
    suffix++
  }
  const common =
    prefix +
    suffix +
    lcsLength(
      oldLines.slice(prefix, oldLength - suffix),
      newLines.slice(prefix, newLength - suffix),
    )
  return { added: newLength - common, removed: oldLength - common }
}

/**
 * Compute lines added/removed from a file-changing tool call.
 * @param name - The tool name (edit_file or write_file).
 * @param input - The raw tool input payload.
 * @param output - The raw tool output payload.
 * @returns Diff stats with added and removed line counts, or null if not applicable.
 */
export function fileDiffStats(
  name: string,
  input: unknown,
  output: unknown,
): { added: number; removed: number } | null {
  if (name === 'edit_file') {
    const inp = (input ?? {}) as Inp
    const replacements = Array.isArray(inp.replacements) ? inp.replacements : []
    if (replacements.length === 0) return null
    let added = 0
    let removed = 0
    for (const entry of replacements) {
      // `replacements` is model-authored, so an entry may be null/undefined or a
      // bare primitive (`[null]`, `["a"]`) — reading `.old_string` off one of
      // those throws a TypeError, and this runs inside a useMemo in the card's
      // RENDER path, so the throw takes down the whole IDE rather than one card
      // (the same hazard `renderIn` guards with `entry ?? {}`). Skip anything
      // that is not an object; a well-formed entry is unaffected.
      if (entry === null || typeof entry !== 'object') continue
      const record = entry as { old_string?: unknown; new_string?: unknown }
      if (typeof record.old_string !== 'string' || typeof record.new_string !== 'string') continue
      const d = diffLineCount(record.old_string.split('\n'), record.new_string.split('\n'))
      added += d.added
      removed += d.removed
    }
    return { added, removed }
  }
  if (name === 'write_file') {
    const diff = (output as Inp)?.diff as
      { type: string; linesAdded: number; linesRemoved: number } | undefined
    if (!diff || diff.type === 'unchanged') return null
    if (diff.type === 'new') return { added: diff.linesAdded, removed: 0 }
    return { added: diff.linesAdded, removed: diff.linesRemoved }
  }
  return null
}

/**
 * Extracts the primary file path from a tool's input, if it operates on a single file.
 * @param name - The tool name.
 * @param input - The raw tool input payload.
 * @returns The file path string, or null if the tool doesn't target a single file.
 */
export function extractFilePath(name: string, input: unknown): string | null {
  const inp = (input ?? {}) as Record<string, unknown>
  switch (name) {
    case 'read_file':
      return readFilePaths(input)[0] ?? null
    case 'write_file':
    case 'edit_file':
    case 'open_file':
      return str(inp.path) || null
    case 'rename_file':
      return str(inp.new_path) || null
    case 'read_molecule_doc':
      // Clicking the card opens the package's README.md (pre-installed in the sandbox).
      return moleculeDocPath(str(inp.name))
    default:
      return null
  }
}
