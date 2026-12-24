/**
 * React-free slash-command metadata — the single source of truth for every
 * `/command` the user can run.
 *
 * This module deliberately imports **nothing at runtime** (no React, no
 * app-ui; the i18n import is types-only, erased from the emitted JS) so it can
 * be consumed on *either* side of the api/app boundary. The IDE chat
 * surfaces (command menu, keyboard dispatcher, `/help`, the `/settings` card)
 * all read from {@link COMMANDS} here, AND the molecule.dev API system prompt
 * can import the same array (via the package's `./command-metadata` subpath
 * export) to render Synthase's "Available Commands" section. One list, two
 * consumers — so the agent can never claim a shipped command (e.g. `/share`)
 * does not exist, and the prompt can never drift behind the registry.
 *
 * Add a new command here (plus a branch in `executeCommand`) and it shows up
 * everywhere automatically — menu, `/help`, `/settings`, and the system prompt.
 *
 * @module
 */

import type { InterpolationValues, TranslateFunction } from '@molecule/app-i18n'

/** Category keys used to group commands in the menu and in `/help`. */
export type CommandCategoryKey =
  'context' | 'code' | 'collaborate' | 'model' | 'settings' | 'support'

/** A command category with its display label. */
export interface CommandCategory {
  /** Stable category key referenced by {@link CommandDef.category}. */
  key: CommandCategoryKey
  /** Human-readable category heading (English default; wrapped in `t()` at render). */
  label: string
}

/** Ordered list of command categories used as section headings. */
export const COMMAND_CATEGORIES: readonly CommandCategory[] = [
  { key: 'context', label: 'Context' },
  { key: 'code', label: 'Code' },
  { key: 'collaborate', label: 'Collaborate' },
  { key: 'model', label: 'Model' },
  { key: 'settings', label: 'Settings' },
  { key: 'support', label: 'Support' },
] as const

/** Metadata describing a single slash command. */
export interface CommandDef {
  /** Command id (the part after the slash, e.g. `'help'`). */
  id: string
  /** Display label including the leading slash (e.g. `'/help'`). */
  label: string
  /**
   * Short description shown in the menu and in `/help` (English default). May
   * contain the `{{agentName}}` interpolation token, filled in by the render
   * sites (command menu, `/help`, `/settings` card) from the host's agent
   * identity (neutral default: "the assistant").
   */
  description: string
  /** Category this command is grouped under. */
  category: CommandCategoryKey
  /**
   * Argument syntax for commands that take options, shown in the `/settings`
   * command reference (English default). `[…]` = optional, `<…>` = required.
   * Omit for commands that take no arguments.
   */
  usage?: string
  /**
   * Alternate short forms (WITHOUT the slash) that also invoke this command —
   * e.g. `['t']` lets `/t <message>` invoke `/teamsay`. Matched by the chat
   * input's command dispatch alongside {@link id}.
   */
  aliases?: readonly string[]
  /**
   * True for a human-only side-channel command handled by the HOST's server
   * (e.g. a team-chat note the agent never sees): the raw `/command` text is
   * sent to the backend, but NO optimistic user bubble is rendered — the server
   * emits the canonical `message` stream event (see the `ChatStreamEvent`
   * union), which IS the visible message, persisted and fanned out live to
   * every project member.
   */
  sideChannel?: boolean
  /**
   * True for commands a read-only project VIEWER may run — the ones that only
   * read, open a view-only surface, or set a per-user/per-device preference
   * (`/cost`, `/settings`, `/help`, `/mic`, …). Everything else writes shared
   * project state or triggers a Synthase turn (which the server 403s for a
   * viewer), so it is **default-denied** for viewers: omitting this flag means a
   * viewer cannot run the command, which is the safe default for any command
   * added later. Host side-channel commands (`sideChannel`, e.g. `/teamsay`) are
   * team communication, not project mutation — they set this so viewers can talk.
   */
  viewerSafe?: boolean
}

/**
 * Every available slash command, grouped by category order. This is the
 * authoritative list — the menu, key handling, `/help`, AND the system prompt's
 * "Available Commands" section all read from it.
 */
export const COMMANDS = [
  // Context
  { id: 'clear', label: '/clear', description: 'Clear conversation', category: 'context' },
  {
    id: 'compact',
    label: '/compact',
    description: 'Compress context to free space',
    category: 'context',
  },
  {
    id: 'cost',
    label: '/cost',
    description: "Show token usage & share of the project's AI allowance",
    category: 'context',
    viewerSafe: true,
  },
  {
    id: 'skills',
    label: '/skills',
    description: 'Browse & load project skills',
    category: 'context',
    usage: '/skills [query]',
  },

  // Code
  { id: 'commit', label: '/commit', description: 'Commit current changes', category: 'code' },
  {
    id: 'explain',
    label: '/explain',
    description: 'Explain code (e.g. /explain @file)',
    category: 'code',
    usage: '/explain [@file | topic]',
  },
  {
    id: 'lint',
    label: '/lint',
    description: 'Run linter and fix issues',
    category: 'code',
    usage: '/lint [path]',
  },
  {
    id: 'test',
    label: '/test',
    description: "List and run the project's tests",
    category: 'code',
    usage: '/test [query | all]',
    aliases: ['tests'],
    // Listing is a read (the platform serves it to viewers too); RUNNING is an
    // editor action, refused by the server and disabled in the card with its
    // reason shown. So a viewer opens the browser and sees what is tested.
    viewerSafe: true,
  },
  {
    id: 'undo',
    label: '/undo',
    description: "Revert last AI turn's file changes",
    category: 'code',
  },
  {
    id: 'scripts',
    label: '/scripts',
    description: 'Browse & run saved scripts and built-in actions',
    category: 'code',
    usage: '/scripts [query]',
  },
  {
    id: 'run',
    label: '/run',
    description: 'Run a saved script or built-in by name',
    category: 'code',
    usage: '/run <name> [--option value]',
  },
  {
    id: 'autocheck',
    label: '/autocheck',
    description: 'Set post-response lint and typecheck delay in seconds (0 = immediate)',
    category: 'code',
    usage: '/autocheck <seconds>',
  },
  {
    id: 'autocommit',
    label: '/autocommit',
    description: 'Auto-commit N seconds after the last file change (0 cancels)',
    category: 'code',
    usage: '/autocommit <seconds>',
  },
  {
    id: 'autofix',
    label: '/autofix',
    description: 'Toggle auto-fix after AI file changes',
    category: 'code',
  },
  {
    id: 'autoapprove',
    label: '/autoapprove',
    description: 'Toggle auto-approving destructive commands (skip the Proceed confirm)',
    category: 'code',
  },

  // Collaborate
  {
    id: 'share',
    label: '/share',
    description: 'Create a public share link for this project',
    category: 'collaborate',
    usage: '/share [viewer | commenter | editor | owner]',
  },

  // Model
  {
    id: 'model',
    label: '/model',
    description: 'Switch the model for any mode (plan, execute, commit messages, compaction)',
    category: 'model',
    usage: '/model [name | --plan | --execute | --commit | --compact]',
    aliases: ['models'],
  },
  { id: 'plan', label: '/plan', description: 'Toggle plan/execute mode', category: 'model' },
  {
    id: 'maxloops',
    label: '/maxloops',
    description: 'Set max tool iterations',
    category: 'model',
    usage: '/maxloops <n>',
  },
  {
    id: 'effort',
    label: '/effort',
    description: "Pick reasoning effort per mode from the model's own levels",
    category: 'model',
    usage: '/effort [--plan|--execute] [level]',
  },

  // Settings
  {
    id: 'settings',
    label: '/settings',
    description: "View & change {{agentName}}'s settings",
    category: 'settings',
    // The settings modal renders read-only for a viewer (every write control is
    // disabled), so opening it to look is fine.
    viewerSafe: true,
  },
  {
    id: 'sounds',
    label: '/sounds',
    description: 'Notification sounds',
    category: 'settings',
    // Per-user, per-device preference (localStorage) — nothing project-shared.
    viewerSafe: true,
  },
  {
    id: 'timestamps',
    label: '/timestamps',
    description: 'Show or hide the time on chat messages and events',
    category: 'settings',
    usage: '/timestamps [on | off]',
    // Per-user, per-device display preference (localStorage) — nothing project-shared.
    viewerSafe: true,
  },
  {
    id: 'mic',
    label: '/mic',
    description: 'Choose the dictation engine (on-device / browser native)',
    category: 'settings',
    viewerSafe: true,
  },
  {
    id: 'dictate',
    label: '/dictate',
    description: 'Choose the dictation engine (alias for /mic)',
    category: 'settings',
    viewerSafe: true,
  },

  // Support
  {
    id: 'help',
    label: '/help',
    description: 'Workflow guide & tips',
    category: 'support',
    viewerSafe: true,
  },
  {
    id: 'report',
    label: '/report',
    description: 'Report a bug or send feedback',
    category: 'support',
    usage: '/report [title]',
    viewerSafe: true,
  },
  {
    id: 'bug',
    label: '/bug',
    description: 'Report a bug (alias for /report)',
    category: 'support',
    usage: '/bug [title]',
    viewerSafe: true,
  },
  {
    id: 'version',
    label: '/version',
    // Host-neutral: carries NO version number (the registry is also rendered into
    // the molecule.dev API system prompt, which can't reach the IDE's version). The
    // IDE menu appends the live version as an inline suffix at its render site —
    // same mechanism as /model's `(Claude)` / /maxloops's `(50)`. See ChatPanel.
    description: 'Show the app version',
    category: 'support',
    viewerSafe: true,
  },
] as const satisfies readonly CommandDef[]

/**
 * The literal id of every command in {@link COMMANDS} — the union the command
 * label helpers switch over. Unlike {@link CommandId} (every `CommandDef` id,
 * including host-added commands), this is closed over the shared registry:
 * adding a command to {@link COMMANDS} extends it, so the label switches below
 * fail to compile until the new command has its label — a command can no longer
 * ship with no translation site.
 */
export type WrittenCommandId = (typeof COMMANDS)[number]['id']

/** Union of all command ids (loosely `string`, since {@link CommandDef.id} is a string). */
export type CommandId = CommandDef['id']

/** A category paired with the commands that belong to it. */
export interface CommandGroup {
  /** The category metadata (key + label). */
  category: CommandCategory
  /** Commands in this category, in registry order. */
  commands: CommandDef[]
}

/**
 * Groups commands under their categories, preserving category and command
 * order and dropping empty categories. Used by the `/settings` command
 * reference (and any other view that lists commands by section) so the
 * grouping stays in sync with the registry automatically.
 *
 * @param commands - Command registry to group (defaults to {@link COMMANDS}).
 * @param categories - Ordered categories (defaults to {@link COMMAND_CATEGORIES}).
 * @returns One {@link CommandGroup} per non-empty category, in category order.
 */
export function groupCommandsByCategory(
  commands: readonly CommandDef[] = COMMANDS,
  categories: readonly CommandCategory[] = COMMAND_CATEGORIES,
): CommandGroup[] {
  const groups: CommandGroup[] = []
  for (const category of categories) {
    const inCategory = commands.filter((c) => c.category === category.key)
    if (inCategory.length > 0) groups.push({ category, commands: inCategory })
  }
  return groups
}

/**
 * True when `text` invokes a side-channel command ({@link CommandDef.sideChannel})
 * from `defs`, matched against the leading `/token` by command id or alias
 * (case-insensitive). Used by the chat input's dispatch AND the auto-send
 * (initialMessage) path so a side-channel send never renders an optimistic
 * "/command …" echo — the server's emitted `message` stream event is the one
 * visible message.
 *
 * @param defs - The command registry to consult (e.g. shared ∪ host commands).
 * @param text - The raw outgoing message text.
 * @returns Whether the text invokes a side-channel command.
 */
export function matchesSideChannelCommand(
  defs: readonly CommandDef[] | undefined,
  text: string,
): boolean {
  const token = text
    .trim()
    .match(/^\/(\S+)(?:\s|$)/)?.[1]
    ?.toLowerCase()
  if (!token) return false
  return !!defs?.some(
    (c) => c.sideChannel && (c.id.toLowerCase() === token || c.aliases?.includes(token)),
  )
}

/** The registry's own command ids, for {@link isRegistryCommandId}. */
const REGISTRY_COMMAND_IDS: ReadonlySet<string> = new Set(COMMANDS.map((c) => c.id))

/**
 * Whether `id` is one of the shared registry's commands ({@link COMMANDS}).
 *
 * Host-provided commands (e.g. molecule.dev's `/deploy`, `/teamsay`) are NOT
 * registry commands: they carry their own English description and have no key
 * in the shared locale bond, so callers render {@link CommandDef.description}
 * directly for them and route registry commands through
 * {@link commandDescription}.
 *
 * @param id - The command id to test.
 * @returns True when the id belongs to the shared registry.
 */
export function isRegistryCommandId(id: string): id is WrittenCommandId {
  return REGISTRY_COMMAND_IDS.has(id)
}

/**
 * The localized one-line description of a registry command (the
 * `ide.chat.cmd.<id>.desc` keys), through the CALLER's translate function so a
 * framework port and a live locale switch both get their own text. One literal
 * `t()` call per registry id, chosen by a switch exhaustive over
 * {@link WrittenCommandId}: adding a command to {@link COMMANDS} without adding
 * its case here is a compile error, so a command can never ship untranslated.
 * Each `defaultValue` is the same English the command's `description` field
 * carries (the text the API system prompt renders), so the English output is
 * identical either way.
 *
 * @param t - The caller's translate function (React passes `useTranslation()`'s `t`).
 * @param id - The command id; MUST be a registry id — narrow a possibly
 *   host-added id with {@link isRegistryCommandId} first.
 * @param values - Interpolation values; the descriptions interpolate
 *   `{{agentName}}` (and the caller's agent identity fills it in).
 * @returns The localized description.
 */
export function commandDescription(
  t: TranslateFunction,
  id: WrittenCommandId,
  values?: InterpolationValues,
): string {
  switch (id) {
    case 'clear':
      return t('ide.chat.cmd.clear.desc', values, { defaultValue: 'Clear conversation' })
    case 'compact':
      return t('ide.chat.cmd.compact.desc', values, {
        defaultValue: 'Compress context to free space',
      })
    case 'cost':
      return t('ide.chat.cmd.cost.desc', values, {
        defaultValue: "Show token usage & share of the project's AI allowance",
      })
    case 'skills':
      return t('ide.chat.cmd.skills.desc', values, { defaultValue: 'Browse & load project skills' })
    case 'commit':
      return t('ide.chat.cmd.commit.desc', values, { defaultValue: 'Commit current changes' })
    case 'explain':
      return t('ide.chat.cmd.explain.desc', values, {
        defaultValue: 'Explain code (e.g. /explain @file)',
      })
    case 'lint':
      return t('ide.chat.cmd.lint.desc', values, { defaultValue: 'Run linter and fix issues' })
    case 'test':
      return t('ide.chat.cmd.test.desc', values, {
        defaultValue: "List and run the project's tests",
      })
    case 'undo':
      return t('ide.chat.cmd.undo.desc', values, {
        defaultValue: "Revert last AI turn's file changes",
      })
    case 'scripts':
      return t('ide.chat.cmd.scripts.desc', values, {
        defaultValue: 'Browse & run saved scripts and built-in actions',
      })
    case 'run':
      return t('ide.chat.cmd.run.desc', values, {
        defaultValue: 'Run a saved script or built-in by name',
      })
    case 'autocheck':
      return t('ide.chat.cmd.autocheck.desc', values, {
        defaultValue: 'Set post-response lint and typecheck delay in seconds (0 = immediate)',
      })
    case 'autocommit':
      return t('ide.chat.cmd.autocommit.desc', values, {
        defaultValue: 'Auto-commit N seconds after the last file change (0 cancels)',
      })
    case 'autofix':
      return t('ide.chat.cmd.autofix.desc', values, {
        defaultValue: 'Toggle auto-fix after AI file changes',
      })
    case 'autoapprove':
      return t('ide.chat.cmd.autoapprove.desc', values, {
        defaultValue: 'Toggle auto-approving destructive commands (skip the Proceed confirm)',
      })
    case 'share':
      return t('ide.chat.cmd.share.desc', values, {
        defaultValue: 'Create a public share link for this project',
      })
    case 'model':
      return t('ide.chat.cmd.model.desc', values, {
        defaultValue: 'Switch the model for any mode (plan, execute, commit messages, compaction)',
      })
    case 'plan':
      return t('ide.chat.cmd.plan.desc', values, { defaultValue: 'Toggle plan/execute mode' })
    case 'maxloops':
      return t('ide.chat.cmd.maxloops.desc', values, { defaultValue: 'Set max tool iterations' })
    case 'effort':
      return t('ide.chat.cmd.effort.desc', values, {
        defaultValue: "Pick reasoning effort per mode from the model's own levels",
      })
    case 'settings':
      return t('ide.chat.cmd.settings.desc', values, {
        defaultValue: "View & change {{agentName}}'s settings",
      })
    case 'sounds':
      return t('ide.chat.cmd.sounds.desc', values, { defaultValue: 'Notification sounds' })
    case 'timestamps':
      return t('ide.chat.cmd.timestamps.desc', values, {
        defaultValue: 'Show or hide the time on chat messages and events',
      })
    case 'mic':
      return t('ide.chat.cmd.mic.desc', values, {
        defaultValue: 'Choose the dictation engine (on-device / browser native)',
      })
    case 'dictate':
      return t('ide.chat.cmd.dictate.desc', values, {
        defaultValue: 'Choose the dictation engine (alias for /mic)',
      })
    case 'help':
      return t('ide.chat.cmd.help.desc', values, { defaultValue: 'Workflow guide & tips' })
    case 'report':
      return t('ide.chat.cmd.report.desc', values, {
        defaultValue: 'Report a bug or send feedback',
      })
    case 'bug':
      return t('ide.chat.cmd.bug.desc', values, {
        defaultValue: 'Report a bug (alias for /report)',
      })
    case 'version':
      return t('ide.chat.cmd.version.desc', values, { defaultValue: 'Show the app version' })
  }
}

/**
 * The localized heading of a command category (the `ide.chat.help.category.<key>`
 * keys), through the CALLER's translate function. One literal `t()` call per
 * {@link CommandCategoryKey}, exhaustive: a new category key fails to compile
 * until it has a heading. Each `defaultValue` equals the category's `label`
 * field, so the English output is unchanged.
 *
 * @param t - The caller's translate function.
 * @param key - The category key.
 * @returns The localized category heading.
 */
export function commandCategoryLabel(t: TranslateFunction, key: CommandCategoryKey): string {
  switch (key) {
    case 'context':
      return t('ide.chat.help.category.context', undefined, { defaultValue: 'Context' })
    case 'code':
      return t('ide.chat.help.category.code', undefined, { defaultValue: 'Code' })
    case 'collaborate':
      return t('ide.chat.help.category.collaborate', undefined, { defaultValue: 'Collaborate' })
    case 'model':
      return t('ide.chat.help.category.model', undefined, { defaultValue: 'Model' })
    case 'settings':
      return t('ide.chat.help.category.settings', undefined, { defaultValue: 'Settings' })
    case 'support':
      return t('ide.chat.help.category.support', undefined, { defaultValue: 'Support' })
  }
}
