<!--
  Deferred post-response auto-check countdown / running banner above the
  auto-fix banner. View only: state and side effects live in `chat:auto-fix`.
-->
<script lang="ts">
  import Icon from '../Icon.svelte'
  import type { ChatContext } from './context.svelte.js'

  /** The section's shared context (auto-check state and dispatchers). */
  let { ctx }: { ctx: ChatContext } = $props()

  const cm = $derived(ctx.env.cm)
  const t = $derived(ctx.env.t)
  const autoCheck = $derived(ctx.autoFix.autoCheck)
</script>

{#if autoCheck.status === 'counting' || autoCheck.status === 'running'}
  <div
    data-mol-id="chat-autocheck-banner"
    class={cm.cn(cm.shrink0, cm.borderT)}
    style="align-items: center; background: rgba(59, 130, 246, 0.06); display: flex; font-size: 12px; gap: 8px; padding: 6px 12px"
  >
    <Icon
      name="check-circle"
      size={14}
      aria-hidden="true"
      style="color: var(--color-primary, #3b82f6); flex-shrink: 0"
    />
    <span style="flex: 1 1 0%; opacity: 0.85">
      {#if autoCheck.status === 'running'}
        {t('ide.chat.autoCheckRunning', undefined, {
          defaultValue: 'Checking code (lint and typecheck)...',
        })}
      {:else if autoCheck.paused}
        {t('ide.chat.autoCheckPaused', undefined, {
          defaultValue: 'Auto-check paused',
        })}
      {:else}
        {t(
          'ide.chat.autoCheckCountdown',
          { seconds: autoCheck.remaining ?? 0 },
          { defaultValue: 'Checking code in {{seconds}}s...' },
        )}
      {/if}
    </span>
    {#if autoCheck.status === 'counting'}
      <button
        type="button"
        data-mol-id="chat-autocheck-now"
        onclick={() => ctx.autoFix.dispatchAutoCheck({ type: 'start' })}
        class={cm.cn(
          cm.button({ variant: 'solid', color: 'primary', size: 'xs' }),
          cm.touchTargetCompact,
        )}
      >
        {t('ide.chat.autoCheckNow', undefined, { defaultValue: 'Check now' })}
      </button>
      {#if autoCheck.paused}
        <button
          type="button"
          data-mol-id="chat-autocheck-resume"
          onclick={() => ctx.autoFix.dispatchAutoCheck({ type: 'resume' })}
          class={cm.cn(
            cm.button({ variant: 'solid', color: 'primary', size: 'xs' }),
            cm.touchTargetCompact,
          )}
        >
          {t('ide.chat.autoFixResume', undefined, { defaultValue: 'Resume' })}
        </button>
      {:else}
        <button
          type="button"
          data-mol-id="chat-autocheck-pause"
          onclick={() => ctx.autoFix.dispatchAutoCheck({ type: 'pause' })}
          class={cm.cn(
            cm.button({ variant: 'solid', color: 'warning', size: 'xs' }),
            cm.touchTargetCompact,
          )}
        >
          {t('ide.chat.autoFixPause', undefined, { defaultValue: 'Pause' })}
        </button>
      {/if}
    {/if}
    <button
      type="button"
      data-mol-id="chat-autocheck-cancel"
      onclick={() => ctx.autoFix.cancelAutoCheck()}
      class={cm.cn(
        cm.button({ variant: 'solid', color: 'secondary', size: 'xs' }),
        cm.touchTargetCompact,
      )}
    >
      {t('ide.chat.autoFixCancel', undefined, { defaultValue: 'Cancel' })}
    </button>
  </div>
{/if}
