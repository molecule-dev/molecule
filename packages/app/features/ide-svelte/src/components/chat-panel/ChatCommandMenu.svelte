<!--
  React's section “Command menu popup” (ChatPanel.tsx lines 5901–6058): the
  grouped slash-command list that opens above the composer while the menu is
  filtering. Renders only when the menu is open AND its filtered list is
  non-empty.

  Commands are grouped by `COMMAND_CATEGORIES`; every category with a match gets
  a header and its rows. A flat index runs across the groups in render order,
  which is what the arrow-key cursor (`selectedIdx`) refers to, so the
  highlighted row fills its background. Each row carries the live state suffix
  React appends for that command: the model in effect (`/model`), the loop cap,
  the auto-fix toggle, the sounds summary and the app version.

  View only: the filtered list comes from the pickers slice, the open menu and
  every live value from the slices through `ctx`.
-->
<script lang="ts">
  import { APP_VERSION } from '@molecule/app-ide-panel-logic'
  import {
    COMMAND_CATEGORIES,
    commandCategoryLabel,
    type CommandDef,
    commandDescription,
    type CommandId,
    isRegistryCommandId,
    SOUND_EVENTS,
    SOUND_MODE_LABELS,
  } from '@molecule/app-ide-panel-logic/panels'

  import type { ChatContext } from './context.svelte.js'

  /** The section's shared context. */
  let { ctx }: { ctx: ChatContext } = $props()

  /** One command row with its flat index across the whole menu. */
  interface CommandRow {
    /** The command. */
    cmd: CommandDef
    /** The row's flat index, the cursor value `selectedIdx` compares against. */
    index: number
  }

  /** One category group with its rows. */
  interface CommandGroup {
    /** The category key (also the group's list key). */
    key: string
    /** The category heading. */
    label: string
    /** The matching commands, with their flat indexes. */
    rows: CommandRow[]
  }

  /** Selected row highlight tint. */
  const SELECTED_ROW_BG = 'color-mix(in srgb, var(--mol-color-primary, #6366f1) 14%, transparent)'

  /**
   * React's grouping: every category in `COMMAND_CATEGORIES` order that has a
   * match, with a flat index assigned while rendering.
   *
   * @param filtered - The commands the menu currently lists.
   * @returns The non-empty groups, in category order.
   */
  function groupCommands(filtered: CommandDef[]): CommandGroup[] {
    let flatIdx = 0
    return COMMAND_CATEGORIES.map(({ key }) => ({
      key,
      label: commandCategoryLabel(ctx.env.t, key),
      rows: filtered
        .filter((cmd) => cmd.category === key)
        .map((cmd) => ({ cmd, index: flatIdx++ })),
    })).filter((group) => group.rows.length > 0)
  }

  /**
   * React's right-aligned state pill text for a command row, or an empty string
   * when the command carries none.
   *
   * @param cmd - The command's definition.
   * @returns The state pill text, or `''`.
   */
  function commandStateBadge(cmd: CommandDef): string {
    if (cmd.id === 'model') {
      // Reflect the model the ACTIVE conversation mode will actually use — the
      // full server chain, never a UI-seeded default. Falls through to the
      // free-tier id only before the catalog loads so the pill never renders
      // empty.
      const effId =
        ctx.models.effectiveModelForMode(ctx.chat.mode === 'plan' ? 'plan' : 'execute') ||
        ctx.models.FREE_TIER_MODEL
      const modelLabel =
        ctx.models.AVAILABLE_MODELS.find((model) => model.id === effId)?.label ?? effId
      return modelLabel
    }
    if (cmd.id === 'maxloops') return `${ctx.models.currentMaxLoops}`
    if (cmd.id === 'autofix') return ctx.models.autoFixEnabled ? 'on' : 'off'
    if (cmd.id === 'sounds') {
      const modes = SOUND_EVENTS.map((event) => ctx.sounds.soundsConfig[event])
      const allSame = modes.every((mode) => mode === modes[0])
      return allSame ? SOUND_MODE_LABELS[modes[0]] : 'mixed'
    }
    if (cmd.id === 'version') {
      // The host-supplied `version` prop, falling back to APP_VERSION. `||` not
      // `??`: an empty-string version prop must still fall back, else the pill
      // is a bare "v".
      return `v${ctx.props.version || APP_VERSION}`
    }
    return ''
  }
</script>

{#if ctx.composer.commandMenu && ctx.pickers.filteredCmds.length > 0}
  {@const grouped = groupCommands(ctx.pickers.filteredCmds)}
  <div
    data-mol-id="chat-command-menu"
    class={ctx.env.cm.cn(ctx.env.cm.surface, ctx.env.cm.borderAll)}
    style="position: absolute; bottom: 100%; left: 0; right: 0; margin-bottom: 0; border-radius: 10px 10px 0 0; z-index: 100; box-shadow: 0 -8px 24px rgba(0,0,0,0.28); display: flex; flex-direction: column; overflow: hidden; max-height: {ctx
      .env.popupMaxHeight}"
  >
    <div
      data-mol-id="chat-command-menu-header"
      style="padding: 7px 12px; border-bottom: 1px solid rgba(128,128,128,0.14); background: rgba(128,128,128,0.04); display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-shrink: 0"
    >
      <span class={ctx.env.cm.cn(ctx.env.cm.fontWeight('semibold'), ctx.env.cm.textSize('xs'))}>
        {ctx.env.t('ide.chat.settings.commandsHeading', undefined, {
          defaultValue: 'Slash commands',
        })}
      </span>
      <span
        class={ctx.env.cm.cn(ctx.env.cm.textMuted, ctx.env.cm.textSize('xs'))}
        style="font-variant-numeric: tabular-nums; opacity: 0.75"
      >
        {ctx.pickers.filteredCmds.length}
      </span>
    </div>
    <div style="overflow-y: auto; flex: 1">
      {#each grouped as group, gi (group.key)}
        <div>
          <!-- Category header -->
          <div
            class={ctx.env.cm.textMuted}
            style="font-size: 10px; font-weight: 600; letter-spacing: 0.06em; text-transform: uppercase; padding: {gi >
            0
              ? '8px 12px 4px'
              : '7px 12px 4px'}; opacity: 0.8{gi > 0
              ? '; border-top: 1px solid rgba(128,128,128,0.12)'
              : ''}"
          >
            {group.label}
          </div>
          <!-- Commands in this group -->
          {#each group.rows as row (row.cmd.id)}
            {@const stateBadge = commandStateBadge(row.cmd)}
            {@const isSelected = row.index === ctx.composer.commandMenu?.selectedIdx}
            <button
              type="button"
              class={ctx.env.cm.w('full')}
              style="display: flex; align-items: baseline; gap: 12px; padding: 7px 12px; border: none; cursor: pointer; color: inherit; text-align: left; font-size: 13px"
              style:background={isSelected ? SELECTED_ROW_BG : 'transparent'}
              onclick={() => void ctx.commands.executeCommand(row.cmd.id as CommandId)}
              onmouseenter={(event) => {
                ;(event.currentTarget as HTMLElement).style.background = isSelected
                  ? SELECTED_ROW_BG
                  : 'rgba(128,128,128,0.12)'
              }}
              onmouseleave={(event) => {
                ;(event.currentTarget as HTMLElement).style.background =
                  row.index === ctx.composer.commandMenu?.selectedIdx
                    ? SELECTED_ROW_BG
                    : 'transparent'
              }}
            >
              <span
                class={ctx.env.cm.fontWeight('semibold')}
                style="font-family: var(--mol-font-mono, monospace); font-size: 12px; flex-shrink: 0; min-width: 13ch"
              >
                {row.cmd.label}
              </span>
              <span
                class={ctx.env.cm.textMuted}
                style="flex: 1; min-width: 0; font-size: 12px; line-height: 1.4"
              >
                {isRegistryCommandId(row.cmd.id)
                  ? commandDescription(ctx.env.t, row.cmd.id, { agentName: ctx.agentName })
                  : row.cmd.description}
              </span>
              {#if stateBadge}
                <span
                  data-mol-id={`chat-command-state-${row.cmd.id}`}
                  style="margin-left: auto; flex-shrink: 0; font-size: 10px; font-weight: 500; font-variant-numeric: tabular-nums; padding: 1px 7px; border-radius: 999px; color: var(--mol-color-primary, #6366f1); background: color-mix(in srgb, var(--mol-color-primary, #6366f1) 14%, transparent); border: 1px solid color-mix(in srgb, var(--mol-color-primary, #6366f1) 34%, transparent); white-space: nowrap"
                >
                  {stateBadge}
                </span>
              {/if}
            </button>
          {/each}
        </div>
      {/each}
    </div>
  </div>
{/if}
