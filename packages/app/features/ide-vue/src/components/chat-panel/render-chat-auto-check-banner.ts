/**
 * The auto-check countdown / running banner: shown while deferred post-response
 * verification (lint and typecheck) is counting down or running.
 *
 * One compact strip directly above the auto-fix banner: a check icon, status
 * text, Check now / Pause or Resume controls while counting, and Cancel.
 *
 * @module
 */

import { h, type VNodeChild } from 'vue'

import { Icon } from '../Icon.js'
import type { ChatCtx } from './context.js'

/**
 * Renders the deferred auto-check countdown or running banner.
 *
 * @param ctx - The panel context (auto-check state, dispatcher, and cancel handler).
 * @returns The banner, or `null` while auto-check is idle.
 */
export function renderChatAutoCheckBanner(ctx: ChatCtx): VNodeChild {
  const cm = ctx.env.cm
  const t = ctx.env.t
  const state = ctx.autoCheck.autoCheck.value
  if (state.status !== 'counting' && state.status !== 'running') return null

  const label =
    state.status === 'running'
      ? t('ide.chat.autoCheckRunning', undefined, {
          defaultValue: 'Checking code (lint and typecheck)...',
        })
      : state.paused
        ? t('ide.chat.autoCheckPaused', undefined, {
            defaultValue: 'Auto-check paused',
          })
        : t(
            'ide.chat.autoCheckCountdown',
            { seconds: state.remaining ?? 0 },
            { defaultValue: 'Checking code in {{seconds}}s...' },
          )

  const btnStyle = { flexShrink: '0', whiteSpace: 'nowrap' }
  const countingButtons: VNodeChild[] =
    state.status === 'counting'
      ? [
          h(
            'button',
            {
              type: 'button',
              'data-mol-id': 'chat-autocheck-now',
              onClick: () => {
                ctx.autoCheck.dispatchAutoCheck({ type: 'start' })
              },
              class: cm.cn(
                cm.button({ variant: 'solid', color: 'primary', size: 'xs' }),
                cm.touchTargetCompact,
              ),
              style: btnStyle,
            },
            [t('ide.chat.autoCheckNow', undefined, { defaultValue: 'Check now' })],
          ),
          state.paused
            ? h(
                'button',
                {
                  type: 'button',
                  'data-mol-id': 'chat-autocheck-resume',
                  onClick: () => {
                    ctx.autoCheck.dispatchAutoCheck({ type: 'resume' })
                  },
                  class: cm.cn(
                    cm.button({ variant: 'solid', color: 'primary', size: 'xs' }),
                    cm.touchTargetCompact,
                  ),
                  style: btnStyle,
                },
                [t('ide.chat.autoFixResume', undefined, { defaultValue: 'Resume' })],
              )
            : h(
                'button',
                {
                  type: 'button',
                  'data-mol-id': 'chat-autocheck-pause',
                  onClick: () => {
                    ctx.autoCheck.dispatchAutoCheck({ type: 'pause' })
                  },
                  class: cm.cn(
                    cm.button({ variant: 'solid', color: 'warning', size: 'xs' }),
                    cm.touchTargetCompact,
                  ),
                  style: btnStyle,
                },
                [t('ide.chat.autoFixPause', undefined, { defaultValue: 'Pause' })],
              ),
        ]
      : []

  return h(
    'div',
    {
      'data-mol-id': 'chat-autocheck-banner',
      class: cm.cn(cm.shrink0, cm.borderT),
      style: {
        display: 'flex',
        alignItems: 'center',
        flexWrap: 'nowrap',
        gap: '6px',
        padding: '6px 12px',
        fontSize: '12px',
        minWidth: '0',
        overflow: 'hidden',
        background: 'rgba(59,130,246,0.06)',
      },
    },
    [
      h(Icon, {
        name: 'check-circle',
        size: 14,
        'aria-hidden': 'true',
        style: { flexShrink: '0', color: 'var(--color-primary, #3b82f6)' },
      }),
      h(
        'span',
        {
          title: label,
          style: {
            flex: '1 1 0%',
            minWidth: '0',
            whiteSpace: 'nowrap',
            overflow: 'hidden',
            textOverflow: 'ellipsis',
            opacity: '0.85',
          },
        },
        [label],
      ),
      ...countingButtons,
      h(
        'button',
        {
          type: 'button',
          'data-mol-id': 'chat-autocheck-cancel',
          onClick: ctx.autoCheck.cancelAutoCheck,
          class: cm.cn(
            cm.button({ variant: 'solid', color: 'secondary', size: 'xs' }),
            cm.touchTargetCompact,
          ),
          style: btnStyle,
        },
        [t('ide.chat.autoFixCancel', undefined, { defaultValue: 'Cancel' })],
      ),
    ],
  )
}
