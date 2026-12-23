<!--
  Composable child of `ChatPanel` that places a custom chip or control inside
  the composer's work tray (`WorkCard`), beside the plan, background-task,
  tests, and commit strips. Automatically opens the tray when mounted and hides
  when a composer popup menu is open. Outside a `ChatPanel`, renders inline.

  Svelte counterpart of `@molecule/app-ide-react`'s `ChatWorkTrayItem`: same
  prop names, same DOM (`<span data-mol-id="chat-work-tray-item">`), and same
  portal/fallback behavior.
-->
<script module lang="ts">
  import type * as types from '../props.js'

  /** Props for `ChatWorkTrayItem`. */
  export type ChatWorkTrayItemProps = types.ChatWorkTrayItemProps
</script>

<script lang="ts">
  import { getContext, untrack } from 'svelte'

  import { BodyPortal } from '@molecule/app-svelte'
  import { getClassMap } from '@molecule/app-ui'

  import { ChatWorkTrayContext, type ChatWorkTrayHostValue } from '../context/chat-work-tray.js'

  let { children, className }: ChatWorkTrayItemProps = $props()

  const cm = getClassMap()
  const host = getContext<ChatWorkTrayHostValue | undefined>(ChatWorkTrayContext) ?? null

  $effect(() => {
    if (!host) return
    return untrack(() => host.registerItem())
  })
</script>

{#snippet content()}
  <span
    data-mol-id="chat-work-tray-item"
    class={cm.cn(className) || undefined}
    style="display: inline-flex; align-items: center; gap: 6px; flex-shrink: 0"
    >{#if typeof children === 'function'}{@render children?.()}{:else if children !== undefined && children !== null}{children}{/if}</span
  >
{/snippet}

{#if !host}
  {@render content()}
{:else if host.trayEl}
  <BodyPortal target={host.trayEl}>
    {@render content()}
  </BodyPortal>
{/if}
