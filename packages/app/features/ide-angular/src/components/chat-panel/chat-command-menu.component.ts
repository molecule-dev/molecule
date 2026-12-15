/**
 * React's section “Command menu popup” (ChatPanel.tsx lines 5901–6058): the
 * `/` slash-command menu anchored above the composer — the categories of
 * `COMMAND_CATEGORIES` that still hold a visible command, the flat selection
 * index React's keyboard handling counts against, and the live state suffix
 * every stateful row carries (`/model`, `/maxloops`, `/autofix`, `/sounds`,
 * `/version`).
 *
 * The visible commands come from the `chat:pickers` slice's `filteredCmds`,
 * exactly the list React derives in that region, and the open state from the
 * composer slice's `commandMenu`. The section renders nothing while either is
 * empty, so the host IS React's conditional root `<div>` with its ClassMap
 * classes and inline style, and it is out of the DOM while React renders
 * nothing (`useHostPresence`).
 *
 * @module
 */

import { Component, inject } from '@angular/core'

import { DEFAULT_AGENT_NAME } from '@molecule/app-ai-chat'
import { useHostPresence } from '@molecule/app-angular'
import { APP_VERSION } from '@molecule/app-ide-panel-logic'
import {
  COMMAND_CATEGORIES,
  commandCategoryLabel,
  commandDescription,
  type CommandId,
  isRegistryCommandId,
  SOUND_EVENTS,
  SOUND_MODE_LABELS,
} from '@molecule/app-ide-panel-logic/panels'
import type { UIClassMap } from '@molecule/app-ui'
import { getClassMap } from '@molecule/app-ui'
import { styleText } from '@molecule/app-ui-angular'

import { ChatChat } from './chat-chat.slice.js'
import { ChatComposer } from './chat-composer.slice.js'
import { ChatInnerState } from './chat-inner-state.js'
import { ChatModels } from './chat-models.slice.js'
import { ChatPickers } from './chat-pickers.slice.js'
import { ChatRenderHandlers } from './chat-render-handlers.slice.js'
import { ChatSounds } from './chat-sounds.slice.js'

/** Selected command row highlight background. */
const SELECTED_ROW_BG = 'color-mix(in srgb, var(--mol-color-primary, #6366f1) 14%, transparent)'

/** One rendered command row, with the flat index React's selection counts. */
interface CommandMenuRow {
  /** The command's id (the row's click target). */
  id: CommandId
  /** The command's slash label. */
  label: string
  /** The localized / declared description. */
  description: string
  /** The live state badge text, or an empty string. */
  stateBadge: string
  /** The row's flat index across every rendered group. */
  index: number
}

/** One rendered category and the rows it holds. */
interface CommandMenuGroup {
  /** The category's key (the group's render key). */
  key: string
  /** The category's label. */
  label: string
  /** The rows in the category. */
  rows: CommandMenuRow[]
  /** Whether the header carries its separator border (every group but the first). */
  bordered: boolean
}

/** React's “Command menu popup” section: the slash-command menu. */
@Component({
  selector: 'div[mol-chat-command-menu]',
  standalone: true,
  host: {
    'data-mol-id': 'chat-command-menu',
    '[class]': 'rootClass',
    '[attr.style]': 'rootStyle()',
  },
  // prettier-ignore
  template: `@if (groups(); as menu) {<div data-mol-id="chat-command-menu-header" [attr.style]="menuHeaderStyle"><span [class]="menuTitleClass">{{ commandsHeading() }}</span><span [class]="menuCountClass" [attr.style]="menuCountStyle">{{ filteredCount() }}</span></div><div style="overflow-y: auto; flex: 1">@for (group of menu; track group.key) {<div><div [class]="cm.textMuted" [attr.style]="headerStyle(group.bordered)">{{ group.label }}</div>@for (row of group.rows; track row.id) {<button type="button" (click)="execute(row.id)" (mouseenter)="onRowEnter($event, row.index)" (mouseleave)="onRowLeave($event, row.index)" [class]="rowClass" [attr.style]="rowStyle(row.index)"><span [class]="labelClass" [attr.style]="labelStyle">{{ row.label }}</span><span [class]="cm.textMuted" [attr.style]="descriptionStyle">{{ row.description }}</span>@if (row.stateBadge) {<span [attr.data-mol-id]="'chat-command-state-' + row.id" [attr.style]="stateBadgeStyle">{{ row.stateBadge }}</span>}</button>}</div>}</div>}`,
})
export class ChatCommandMenu {
  /** The shared panel state (the props the suffix reads). */
  private readonly state = inject(ChatInnerState)

  /** The composer slice: the menu's open state and the selected row. */
  private readonly composer = inject(ChatComposer)

  /** The pickers slice: React's `filteredCmds`. */
  private readonly pickers = inject(ChatPickers)

  /** The chat slice: the mode whose effective model the `/model` row names. */
  private readonly chat = inject(ChatChat)

  /** The models slice: the catalog, the loop cap and the auto-fix preference. */
  private readonly models = inject(ChatModels)

  /** The sounds slice: the saved notification-sound preference. */
  private readonly sounds = inject(ChatSounds)

  /** The render-handlers slice: the rows' stable command dispatcher. */
  private readonly handlers = inject(ChatRenderHandlers)

  /** The bonded ClassMap (styling tokens resolve at render time). */
  protected readonly cm: UIClassMap = getClassMap()

  /** React's root ClassMap classes (`cm.cn(cm.surface, cm.borderAll)`). */
  protected readonly rootClass: string

  /** The rows' ClassMap class (`cm.w('full')`). */
  protected readonly rowClass: string

  /** The menu header title's ClassMap classes. */
  protected readonly menuTitleClass: string

  /** The menu header count's ClassMap classes. */
  protected readonly menuCountClass: string

  /** The menu header bar's inline style. */
  protected readonly menuHeaderStyle = styleText({
    padding: '7px 12px',
    borderBottom: '1px solid rgba(128,128,128,0.14)',
    background: 'rgba(128,128,128,0.04)',
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: '8px',
    flexShrink: 0,
  })

  /** The menu header count's inline style. */
  protected readonly menuCountStyle = styleText({
    fontVariantNumeric: 'tabular-nums',
    opacity: 0.75,
  })

  /** The slash label's ClassMap class (`cm.fontWeight('semibold')`). */
  protected readonly labelClass: string

  /** The description line's inline style. */
  protected readonly descriptionStyle = styleText({
    flex: 1,
    minWidth: 0,
    fontSize: '12px',
    lineHeight: 1.4,
  })

  /** The state pill's inline style. */
  protected readonly stateBadgeStyle = styleText({
    marginLeft: 'auto',
    flexShrink: 0,
    fontSize: '10px',
    fontWeight: 500,
    fontVariantNumeric: 'tabular-nums',
    padding: '1px 7px',
    borderRadius: '999px',
    color: 'var(--mol-color-primary, #6366f1)',
    background: 'color-mix(in srgb, var(--mol-color-primary, #6366f1) 14%, transparent)',
    border: '1px solid color-mix(in srgb, var(--mol-color-primary, #6366f1) 34%, transparent)',
    whiteSpace: 'nowrap',
  })

  /** Composes the fixed ClassMap classes once, and keeps the host in the page only while the menu shows. */
  constructor() {
    this.rootClass = this.cm.cn(this.cm.surface, this.cm.borderAll)
    this.rowClass = this.cm.w('full')
    this.menuTitleClass = this.cm.cn(this.cm.fontWeight('semibold'), this.cm.textSize('xs'))
    this.menuCountClass = this.cm.cn(this.cm.textMuted, this.cm.textSize('xs'))
    this.labelClass = this.cm.fontWeight('semibold')
    useHostPresence(() => this.groups() !== null)
  }

  /**
   * The localized header heading ("Slash commands").
   *
   * @returns The heading text.
   */
  protected commandsHeading(): string {
    void this.state.env.locale()
    return this.state.env.t('ide.chat.settings.commandsHeading', undefined, {
      defaultValue: 'Slash commands',
    })
  }

  /**
   * The visible command count shown in the menu header.
   *
   * @returns The count of filtered commands.
   */
  protected filteredCount(): number {
    return this.pickers.filteredCmds().length
  }

  /**
   * React's grouped, filtered command list — null while the menu is closed or
   * every command is filtered out, so nothing renders at all.
   *
   * @returns The groups to render, or null.
   */
  protected groups(): CommandMenuGroup[] | null {
    void this.state.env.locale()
    if (!this.composer.commandMenu()) return null
    const filtered = this.pickers.filteredCmds()
    if (filtered.length === 0) return null
    let flatIdx = 0
    const grouped = COMMAND_CATEGORIES.map(({ key }) => ({
      key: key as string,
      label: commandCategoryLabel(this.state.env.t, key),
      rows: filtered
        .filter((cmd) => cmd.category === key)
        .map((cmd) => {
          const row: CommandMenuRow = {
            id: cmd.id as CommandId,
            label: cmd.label,
            description: this.descriptionOf(cmd.id, cmd.description),
            stateBadge: this.stateBadgeOf(cmd.id),
            index: flatIdx,
          }
          flatIdx += 1
          return row
        }),
    }))
      .filter((group) => group.rows.length > 0)
      .map((group, index) => ({ ...group, bordered: index > 0 }))
    return grouped
  }

  /**
   * The row's description: the localized registry text, else its declared one.
   *
   * @param id - The command's id.
   * @param description - The command's declared description.
   * @returns The description to render.
   */
  private descriptionOf(id: string, description: string): string {
    return isRegistryCommandId(id)
      ? commandDescription(this.state.env.t, id, { agentName: this.agentName() })
      : description
  }

  /**
   * The live state pill a stateful row carries, exactly as React builds it.
   *
   * @param id - The command's id.
   * @returns The state pill text, or an empty string.
   */
  private stateBadgeOf(id: string): string {
    if (id === 'model') {
      // Reflect the model the ACTIVE conversation mode will actually use —
      // never a UI-seeded default. Falls through to the free-tier id only
      // before the catalog loads so the pill never renders empty (P3-16).
      const effId =
        this.models.effectiveModelForMode(this.chat.mode() === 'plan' ? 'plan' : 'execute') ||
        this.models.FREE_TIER_MODEL()
      const modelLabel = this.models.AVAILABLE_MODELS().find((m) => m.id === effId)?.label ?? effId
      return modelLabel
    }
    if (id === 'maxloops') return `${this.models.currentMaxLoops()}`
    if (id === 'autofix') return this.models.autoFixEnabled() ? 'on' : 'off'
    if (id === 'sounds') {
      const config = this.sounds.soundsConfig()
      const modes = SOUND_EVENTS.map((event) => config[event])
      const allSame = modes.every((mode) => mode === modes[0])
      return allSame ? SOUND_MODE_LABELS[modes[0]] : 'mixed'
    }
    if (id === 'version') {
      // `||` not `??`: an empty-string version prop must still fall back to
      // APP_VERSION (else the pill is a bare "v").
      return `v${this.state.props().version || APP_VERSION}`
    }
    return ''
  }

  /**
   * The menu root's inline style (anchored above the composer, capped height).
   *
   * @returns React's style object for the root element.
   */
  protected rootStyle(): string | null {
    return styleText({
      position: 'absolute',
      bottom: '100%',
      left: 0,
      right: 0,
      marginBottom: 0,
      borderRadius: '10px 10px 0 0',
      zIndex: 100,
      boxShadow: '0 -8px 24px rgba(0,0,0,0.28)',
      display: 'flex',
      flexDirection: 'column',
      overflow: 'hidden',
      maxHeight: this.state.env.popupMaxHeight(),
    })
  }

  /**
   * A category header's inline style.
   *
   * @param bordered - Whether this header carries its top separator.
   * @returns React's style object for the header.
   */
  protected headerStyle(bordered: boolean): string | null {
    return styleText({
      fontSize: '10px',
      fontWeight: 600,
      letterSpacing: '0.06em',
      textTransform: 'uppercase',
      padding: bordered ? '8px 12px 4px' : '7px 12px 4px',
      opacity: 0.8,
      ...(bordered ? { borderTop: '1px solid rgba(128,128,128,0.12)' } : {}),
    })
  }

  /**
   * A row's inline style, tinted when it is the keyboard selection.
   *
   * @param index - The row's flat index.
   * @returns React's style object for the row.
   */
  protected rowStyle(index: number): string | null {
    const selected = index === this.composer.commandMenu()?.selectedIdx
    return styleText({
      display: 'flex',
      alignItems: 'baseline',
      gap: '12px',
      padding: '7px 12px',
      border: 'none',
      cursor: 'pointer',
      color: 'inherit',
      textAlign: 'left',
      fontSize: '13px',
      background: selected ? SELECTED_ROW_BG : 'transparent',
    })
  }

  /** The slash label's inline style (fixed monospace column). */
  protected readonly labelStyle = styleText({
    fontFamily: 'var(--mol-font-mono, monospace)',
    fontSize: '12px',
    flexShrink: 0,
    // Fixed label column so every description starts at the same x (widest
    // built-in label is '/autoapprove' = 12ch). ClassMap can't express a fixed
    // column width, so it's inline.
    minWidth: '13ch',
  })

  /**
   * Runs one row's command through the stable dispatcher.
   *
   * @param id - The command's id.
   */
  protected execute(id: CommandId): void {
    void this.handlers.stableExecuteCommand(id)
  }

  /**
   * React's `onMouseEnter` row tint.
   *
   * @param event - The mouse event (its target is the row).
   * @param index - The row's flat index.
   */
  protected onRowEnter(event: Event, index: number): void {
    const element = event.currentTarget as HTMLElement
    element.style.background =
      index === this.composer.commandMenu()?.selectedIdx
        ? SELECTED_ROW_BG
        : 'rgba(128,128,128,0.12)'
  }

  /**
   * React's `onMouseLeave` row tint: the selection tint when this row is the
   * keyboard selection, transparent otherwise.
   *
   * @param event - The mouse event (its target is the row).
   * @param index - The row's flat index.
   */
  protected onRowLeave(event: Event, index: number): void {
    const element = event.currentTarget as HTMLElement
    element.style.background =
      index === this.composer.commandMenu()?.selectedIdx ? SELECTED_ROW_BG : 'transparent'
  }

  /**
   * The agent's display name (React's resolved `agentName`).
   *
   * @returns The agent name.
   */
  private agentName(): string {
    return this.state.props().agentName ?? DEFAULT_AGENT_NAME
  }
}
