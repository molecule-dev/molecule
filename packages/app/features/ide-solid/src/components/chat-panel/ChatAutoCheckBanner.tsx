/**
 * The auto-check countdown and running banner, shown right above the auto-fix
 * banner while a deferred post-turn lint/typecheck check is counting down or
 * running.
 *
 * @module
 */

import type { JSX } from 'solid-js'
import { Show } from 'solid-js'

import { isAutoCheckActive } from '@molecule/app-ide-panel-logic/panels'

import { Icon } from '../Icon.jsx'
import type { ChatInnerCtx } from './context.js'

/** Props for {@link ChatAutoCheckBanner}. */
export interface ChatAutoCheckBannerProps {
  /** The inner panel's shared state. */
  ctx: ChatInnerCtx
}

/**
 * Renders the deferred auto-check countdown / running banner.
 * @param props - The inner ctx (the auto-check state and its actions).
 * @returns The banner, or nothing while auto-check is idle.
 */
export function ChatAutoCheckBanner(props: ChatAutoCheckBannerProps): JSX.Element {
  const ctx = props.ctx
  const cm = ctx.env.cm
  const t = ctx.env.t

  const label = (): string =>
    ctx.autoCheck.autoCheck().status === 'running'
      ? t('ide.chat.autoCheckRunning', undefined, {
          defaultValue: 'Checking code (lint and typecheck)...',
        })
      : ctx.autoCheck.autoCheck().paused
        ? t('ide.chat.autoCheckPaused', undefined, {
            defaultValue: 'Auto-check paused',
          })
        : t(
            'ide.chat.autoCheckCountdown',
            { seconds: ctx.autoCheck.autoCheck().remaining ?? 0 },
            { defaultValue: 'Checking code in {{seconds}}s...' },
          )
  const btnStyle = { 'flex-shrink': '0', 'white-space': 'nowrap' as const }

  return (
    <Show when={isAutoCheckActive(ctx.autoCheck.autoCheck())}>
      <div
        data-mol-id="chat-autocheck-banner"
        class={cm.cn(cm.shrink0, cm.borderT)}
        style={{
          display: 'flex',
          'align-items': 'center',
          'flex-wrap': 'nowrap',
          gap: '6px',
          padding: '6px 12px',
          'font-size': '12px',
          'min-width': '0',
          overflow: 'hidden',
          background: 'rgba(59, 130, 246, 0.06)',
        }}
      >
        <Icon
          name="check-circle"
          size={14}
          aria-hidden="true"
          style={{ 'flex-shrink': '0', color: 'var(--color-primary, #3b82f6)' }}
        />
        <span
          title={label()}
          style={{
            flex: '1 1 0%',
            'min-width': '0',
            'white-space': 'nowrap',
            overflow: 'hidden',
            'text-overflow': 'ellipsis',
            opacity: '0.85',
          }}
        >
          {label()}
        </span>
        <Show when={ctx.autoCheck.autoCheck().status === 'counting'}>
          <button
            type="button"
            data-mol-id="chat-autocheck-now"
            onClick={() => {
              ctx.autoCheck.dispatchAutoCheck({ type: 'start' })
            }}
            class={cm.cn(
              cm.button({ variant: 'solid', color: 'primary', size: 'xs' }),
              cm.touchTargetCompact,
            )}
            style={btnStyle}
          >
            {t('ide.chat.autoCheckNow', undefined, { defaultValue: 'Check now' })}
          </button>
          <Show
            when={ctx.autoCheck.autoCheck().paused}
            fallback={
              <button
                type="button"
                data-mol-id="chat-autocheck-pause"
                onClick={() => {
                  ctx.autoCheck.dispatchAutoCheck({ type: 'pause' })
                }}
                class={cm.cn(
                  cm.button({ variant: 'solid', color: 'warning', size: 'xs' }),
                  cm.touchTargetCompact,
                )}
                style={btnStyle}
              >
                {t('ide.chat.autoFixPause', undefined, { defaultValue: 'Pause' })}
              </button>
            }
          >
            <button
              type="button"
              data-mol-id="chat-autocheck-resume"
              onClick={() => {
                ctx.autoCheck.dispatchAutoCheck({ type: 'resume' })
              }}
              class={cm.cn(
                cm.button({ variant: 'solid', color: 'primary', size: 'xs' }),
                cm.touchTargetCompact,
              )}
              style={btnStyle}
            >
              {t('ide.chat.autoFixResume', undefined, { defaultValue: 'Resume' })}
            </button>
          </Show>
        </Show>
        <button
          type="button"
          data-mol-id="chat-autocheck-cancel"
          onClick={() => {
            ctx.autoCheck.cancelAutoCheck()
          }}
          class={cm.cn(
            cm.button({ variant: 'solid', color: 'secondary', size: 'xs' }),
            cm.touchTargetCompact,
          )}
          style={btnStyle}
        >
          {t('ide.chat.autoFixCancel', undefined, { defaultValue: 'Cancel' })}
        </button>
      </div>
    </Show>
  )
}
