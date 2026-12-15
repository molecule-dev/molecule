/**
 * The command menu popup — React's render section "Command menu popup".
 *
 * The menu lists the commands the composer's typed text leaves visible, grouped
 * by category, with a live state suffix on the rows whose setting has a current
 * value (`/model`, `/maxloops`, `/autofix`, `/sounds`, `/version`). It is owned
 * by U6, nested inside the input area.
 *
 * The visible list is the pickers slice's `filteredCmds`, which React derives in
 * its `chat:pickers` region and the keyboard handling reads too.
 *
 * @module
 */

import { h, type VNodeChild } from 'vue'

import { DEFAULT_AGENT_NAME } from '@molecule/app-ai-chat'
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

import type { ChatCtx } from './context.js'

/**
 * Renders the command menu.
 *
 * @param ctx - The panel context (the open menu, its filtered commands and the
 *   live state each row's suffix reads).
 * @returns The menu, or `null` while it is closed or has no visible command.
 */
export function renderChatCommandMenu(ctx: ChatCtx): VNodeChild {
  const commandMenu = ctx.composer.commandMenu.value
  const filteredCmds = ctx.pickers.filteredCmds.value
  if (!commandMenu || filteredCmds.length === 0) return null

  const cm = ctx.env.cm
  const t = ctx.env.t
  const mode = ctx.chat.mode.value
  const availableModels = ctx.models.AVAILABLE_MODELS.value
  const freeTierModel = ctx.models.FREE_TIER_MODEL.value
  const currentMaxLoops = ctx.models.currentMaxLoops.value
  const autoFixEnabled = ctx.models.autoFixEnabled.value
  const soundsConfig = ctx.sounds.soundsConfig.value
  const version = ctx.props.version
  const agentName = ctx.props.agentName ?? DEFAULT_AGENT_NAME

  // Build flat index → command mapping while rendering grouped. The row index
  // is what the selection highlight compares against.
  let flatIdx = 0
  // Determine which categories have commands in the filtered set.
  const grouped = COMMAND_CATEGORIES.map(({ key }) => ({
    key,
    label: commandCategoryLabel(t, key),
    cmds: filteredCmds.filter((command) => command.category === key),
  })).filter((group) => group.cmds.length > 0)

  const selectedBg = 'color-mix(in srgb, var(--mol-color-primary, #6366f1) 14%, transparent)'

  return h(
    'div',
    {
      'data-mol-id': 'chat-command-menu',
      class: cm.cn(cm.surface, cm.borderAll),
      style: {
        position: 'absolute',
        bottom: '100%',
        left: '0px',
        right: '0px',
        marginBottom: '0px',
        borderRadius: '10px 10px 0 0',
        zIndex: '100',
        boxShadow: '0 -8px 24px rgba(0,0,0,0.28)',
        display: 'flex',
        flexDirection: 'column',
        overflow: 'hidden',
        maxHeight: ctx.env.popupMaxHeight.value,
      },
    },
    [
      h(
        'div',
        {
          'data-mol-id': 'chat-command-menu-header',
          style: {
            padding: '7px 12px',
            borderBottom: '1px solid rgba(128,128,128,0.14)',
            background: 'rgba(128,128,128,0.04)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: '8px',
            flexShrink: '0',
          },
        },
        [
          h('span', { class: cm.cn(cm.fontWeight('semibold'), cm.textSize('xs')) }, [
            t('ide.chat.settings.commandsHeading', undefined, {
              defaultValue: 'Slash commands',
            }),
          ]),
          h(
            'span',
            {
              class: cm.cn(cm.textMuted, cm.textSize('xs')),
              style: { fontVariantNumeric: 'tabular-nums', opacity: '0.75' },
            },
            [String(filteredCmds.length)],
          ),
        ],
      ),
      h(
        'div',
        { style: { overflowY: 'auto', flex: '1' } },
        grouped.map((group, groupIdx) =>
          h('div', { key: group.key }, [
            // Category header.
            h(
              'div',
              {
                class: cm.textMuted,
                style: {
                  fontSize: '10px',
                  fontWeight: '600',
                  letterSpacing: '0.06em',
                  textTransform: 'uppercase',
                  padding: groupIdx > 0 ? '8px 12px 4px' : '7px 12px 4px',
                  opacity: '0.8',
                  ...(groupIdx > 0 ? { borderTop: '1px solid rgba(128,128,128,0.12)' } : {}),
                },
              },
              [group.label],
            ),
            // Commands in this group.
            ...group.cmds.map((command) => {
              const thisIdx = flatIdx++
              // Live state pill.
              let stateBadge = ''
              if (command.id === 'model') {
                // Reflect the model the ACTIVE conversation mode will
                // actually use — the full server chain (per-mode → saved
                // default → server per-mode default → clamp), never a
                // UI-seeded default. Falls through to the free-tier id only
                // before the catalog loads so the pill never renders empty.
                const effectiveId =
                  ctx.models.effectiveModelForMode(mode === 'plan' ? 'plan' : 'execute') ||
                  freeTierModel
                const modelLabel =
                  availableModels.find((model) => model.id === effectiveId)?.label ?? effectiveId
                stateBadge = modelLabel
              } else if (command.id === 'maxloops') stateBadge = `${currentMaxLoops}`
              else if (command.id === 'autofix') stateBadge = autoFixEnabled ? 'on' : 'off'
              else if (command.id === 'sounds') {
                const modes = SOUND_EVENTS.map((event) => soundsConfig[event])
                const allSame = modes.every((soundMode) => soundMode === modes[0])
                stateBadge = allSame ? SOUND_MODE_LABELS[modes[0]] : 'mixed'
              } else if (command.id === 'version') {
                // Show the app's current version right in the /version
                // row. `||` not `??`: an empty-string version prop
                // must still fall back to APP_VERSION.
                stateBadge = `v${version || APP_VERSION}`
              }
              const isSelected = thisIdx === commandMenu.selectedIdx
              return h(
                'button',
                {
                  // mol-bespoke-button: command menu row — full-width list item in the / popup
                  key: command.id,
                  type: 'button',
                  onClick: () => {
                    void ctx.commands.executeCommand(command.id as CommandId)
                  },
                  onMouseenter: (event: MouseEvent) => {
                    const el = event.currentTarget
                    if (el instanceof HTMLElement)
                      el.style.background = isSelected ? selectedBg : 'rgba(128,128,128,0.12)'
                  },
                  onMouseleave: (event: MouseEvent) => {
                    const el = event.currentTarget
                    if (el instanceof HTMLElement)
                      el.style.background = isSelected ? selectedBg : 'transparent'
                  },
                  class: cm.w('full'),
                  style: {
                    display: 'flex',
                    alignItems: 'baseline',
                    gap: '12px',
                    padding: '7px 12px',
                    border: 'none',
                    cursor: 'pointer',
                    color: 'inherit',
                    textAlign: 'left',
                    fontSize: '13px',
                    background: isSelected ? selectedBg : 'transparent',
                  },
                },
                [
                  h(
                    'span',
                    {
                      class: cm.fontWeight('semibold'),
                      style: {
                        fontFamily: 'var(--mol-font-mono, monospace)',
                        fontSize: '12px',
                        flexShrink: '0',
                        // Fixed label column so every description starts at
                        // the same x (widest built-in label is '/autoapprove' = 12ch).
                        minWidth: '13ch',
                      },
                    },
                    [command.label],
                  ),
                  h(
                    'span',
                    {
                      class: cm.textMuted,
                      style: {
                        flex: '1',
                        minWidth: '0px',
                        fontSize: '12px',
                        lineHeight: '1.4',
                      },
                    },
                    [
                      isRegistryCommandId(command.id)
                        ? commandDescription(t, command.id, { agentName })
                        : command.description,
                    ],
                  ),
                  stateBadge
                    ? h(
                        'span',
                        {
                          'data-mol-id': `chat-command-state-${command.id}`,
                          style: {
                            marginLeft: 'auto',
                            flexShrink: '0',
                            fontSize: '10px',
                            fontWeight: '500',
                            fontVariantNumeric: 'tabular-nums',
                            padding: '1px 7px',
                            borderRadius: '999px',
                            color: 'var(--mol-color-primary, #6366f1)',
                            background:
                              'color-mix(in srgb, var(--mol-color-primary, #6366f1) 14%, transparent)',
                            border:
                              '1px solid color-mix(in srgb, var(--mol-color-primary, #6366f1) 34%, transparent)',
                            whiteSpace: 'nowrap',
                          },
                        },
                        [stateBadge],
                      )
                    : null,
                ],
              )
            }),
          ]),
        ),
      ),
      // Footer removed (P3-21): the "Report a problem" link is redundant with
      // /report (or /bug), and the version text is now surfaced on demand via
      // the /version command.
    ],
  )
}
