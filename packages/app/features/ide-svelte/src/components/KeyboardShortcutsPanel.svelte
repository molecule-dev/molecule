<!-- The IDE shortcut reference and its dialog-scoped keyboard navigation. -->
<script module lang="ts">
  import { SvelteMap } from 'svelte/reactivity'

  import type { ShortcutEntry } from '@molecule/app-ide-panel-logic'

  import type { KeyboardShortcutsPanelProps } from '../types.js'

  /** One category's rows and the flat index its first row holds. */
  interface ShortcutGroup {
    /** The category name (`''` for the uncategorized rows). */
    category: string
    /** The rows in that category, in prop order. */
    entries: ShortcutEntry[]
    /** The flat index of the group's first row (React's render counter). */
    start: number
  }

  /**
   * Groups shortcuts by category, preserving insertion order, and records the
   * flat index each group's first row renders at.
   *
   * @param shortcuts - Flat list of shortcut entries.
   * @returns The groups, in first-occurrence order, with their flat offsets.
   */
  function groupByCategory(shortcuts: ShortcutEntry[]): ShortcutGroup[] {
    const groups = new SvelteMap<string, ShortcutEntry[]>()
    for (const entry of shortcuts) {
      const cat = entry.category ?? ''
      const list = groups.get(cat)
      if (list) {
        list.push(entry)
      } else {
        groups.set(cat, [entry])
      }
    }
    const out: ShortcutGroup[] = []
    let start = 0
    for (const [category, entries] of groups) {
      out.push({ category, entries, start })
      start += entries.length
    }
    return out
  }

  /**
   * The badge's inline style for a theme (React's `KeyBadge` `kbd`).
   *
   * @param light - Whether the light theme is active.
   * @returns The style attribute text.
   */
  function badgeStyle(light: boolean): string {
    return `display: inline-block; padding: 2px 6px; font-size: 11px; font-family: var(--mol-font-sans, system-ui, sans-serif); line-height: 16px; border-radius: 3px; border: 1px solid ${
      light ? 'rgba(0,0,0,0.15)' : 'rgba(255,255,255,0.15)'
    }; background: ${light ? 'rgba(0,0,0,0.05)' : 'rgba(255,255,255,0.08)'}; color: var(--mol-color-text, currentColor); min-width: 20px; text-align: center`
  }
</script>

<script lang="ts">
  import { useThemeMode, useTranslation } from '@molecule/app-svelte'
  import { getClassMap, type OverlayTarget } from '@molecule/app-ui'
  import { Modal } from '@molecule/app-ui-svelte'

  let { shortcuts, onDismiss, children, className }: KeyboardShortcutsPanelProps = $props()

  const { t } = useTranslation()
  const mode = useThemeMode()

  let selectedIndex = $state(0)
  let dialog = $state<HTMLDivElement | null>(null)
  const dialogTarget: OverlayTarget = {
    get current() {
      return dialog
    },
  }
  let listEl = $state<HTMLDivElement | null>(null)

  const cm = $derived(getClassMap())
  const light = $derived($mode === 'light')

  // The rows grouped by category, in first-occurrence order, with their flat
  // offsets — and the flat list for keyboard navigation indexing.
  const groups = $derived.by(() => groupByCategory(shortcuts))
  const flatEntries = $derived(groups.flatMap((group) => group.entries))

  // The selected-row tint follows the theme primary (so a rebranded app tints
  // its own picker), never a literal blue; the hex is only the CSS-var fallback.
  const selectedBg = $derived(
    $mode === 'light'
      ? 'color-mix(in srgb, var(--mol-color-primary, #4070e0) 12%, transparent)'
      : 'color-mix(in srgb, var(--mol-color-primary, #4070e0) 25%, transparent)',
  )

  // Scroll selected item into view
  $effect(() => {
    const buttons = listEl?.querySelectorAll('[data-shortcut-row]')
    const el = buttons?.[selectedIndex] as HTMLElement | undefined
    el?.scrollIntoView({ block: 'nearest' })
  })

  /**
   * The keyboard navigation: the arrows move the highlight over the flat
   * row order (clamped), Enter runs the highlighted row when it has a
   * handler. The dialog owns Escape.
   *
   * @param event - The key press.
   */
  function handleKeyDown(event: KeyboardEvent): void {
    if (event.altKey || event.ctrlKey || event.metaKey) return
    switch (event.key) {
      case 'ArrowDown':
        if (flatEntries.length === 0) break
        event.preventDefault()
        selectedIndex = Math.min(selectedIndex + 1, flatEntries.length - 1)
        break
      case 'ArrowUp':
        if (flatEntries.length === 0) break
        event.preventDefault()
        selectedIndex = Math.max(selectedIndex - 1, 0)
        break
      case 'Enter': {
        if (
          event.target instanceof Element &&
          event.target.closest('button:not([data-shortcut-row])')
        ) {
          break
        }
        event.preventDefault()
        const entry = flatEntries[selectedIndex]
        if (entry?.execute) {
          entry.execute()
          onDismiss()
        }
        break
      }
    }
  }
</script>

<Modal
  className={cm.cn(className)}
  open
  onClose={onDismiss}
  bind:ref={dialog}
  initialFocus={dialogTarget}
  onKeyDown={handleKeyDown}
  showCloseButton={false}
  aria-label={t('ide.shortcuts.title', undefined, { defaultValue: 'Keyboard Shortcuts' })}
  style={{ maxHeight: '70vh' }}
>
  <!-- Header -->
  <div
    style="display: flex; align-items: center; justify-content: space-between; padding: 14px 16px 10px; border-bottom: 1px solid var(--color-border, #333); flex-shrink: 0"
  >
    <span style="font-size: 14px; font-weight: 600">
      {t('ide.shortcuts.title', undefined, { defaultValue: 'Keyboard Shortcuts' })}
    </span>
    <!-- mol-bespoke-button: icon-only ✕ panel dismiss — the IDE's one
        dismiss mark (same SVG, same 4px-radius square box, same hover
        scrim as the tab close and the chat-card dismisses), on the full
        44px coarse floor DESIGN.md reserves for icon-only ✕ dismisses.
        It was a bare text × with no label and no hit floor. -->
    <button
      type="button"
      data-mol-id="shortcuts-close"
      onclick={onDismiss}
      aria-label={t('ide.shortcuts.close', undefined, { defaultValue: 'Close' })}
      title={t('ide.shortcuts.close', undefined, { defaultValue: 'Close' })}
      class={cm.cn(cm.touchTarget, cm.shrink0)}
      style="display: inline-flex; align-items: center; justify-content: center; width: 18px; height: 18px; border-radius: 3px; border: medium; background: transparent; color: inherit; cursor: pointer; opacity: 0.6; transition: opacity 100ms, background 100ms"
      onmouseenter={(e) => {
        e.currentTarget.style.opacity = '1'
        e.currentTarget.style.background = 'rgba(128,128,128,0.2)'
      }}
      onmouseleave={(e) => {
        e.currentTarget.style.opacity = '0.6'
        e.currentTarget.style.background = 'transparent'
      }}
    >
      <svg width="11" height="11" viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <path
          d="M3 3l10 10M13 3L3 13"
          stroke="currentColor"
          stroke-width="1.6"
          stroke-linecap="round"
        ></path>
      </svg>
    </button>
  </div>

  <!-- Shortcut list -->
  <div bind:this={listEl} style="flex: 1 1 0%; overflow: auto; padding: 8px 0px">
    {#each groups as group (group.category)}
      <div>
        {#if group.category}
          <div
            style="padding: 8px 16px 4px; font-size: 11px; font-weight: 600; text-transform: uppercase; letter-spacing: 0.05em; color: var(--mol-color-text-secondary, #888)"
          >
            {group.category}
          </div>
        {/if}
        {#each group.entries as entry, j (entry.label)}
          {@const idx = group.start + j}
          <!-- The selected-row tint goes through a directive: a one-shot
               style-attribute parse drops `background: transparent`, the way
               QuickPicker's border image does. -->
          <button
            type="button"
            data-shortcut-row="true"
            data-mol-id={`shortcut-row-${idx}`}
            onclick={() => {
              if (entry.execute) {
                entry.execute()
                onDismiss()
              }
            }}
            onmouseenter={() => {
              selectedIndex = idx
            }}
            class={cm.touchTargetCompact}
            style:background={idx === selectedIndex ? selectedBg : 'transparent'}
            style={`display: flex; align-items: center; justify-content: space-between; padding: 6px 16px; font-size: 13px; width: 100%; border: none; color: var(--mol-color-text, currentColor); cursor: ${
              entry.execute ? 'pointer' : 'default'
            }; text-align: left; border-radius: 0px`}
          >
            <span>{entry.label}</span>
            <span style="display: flex; gap: 4px; flex-shrink: 0; margin-left: 16px">
              {#each entry.keys.split(' ') as part, i (i)}
                <kbd style={badgeStyle(light)}>{part}</kbd>
              {/each}
            </span>
          </button>
        {/each}
      </div>
    {/each}
  </div>

  <!-- Footer hint -->
  <div
    style="padding: 8px 16px; border-top: 1px solid var(--color-border, #333); font-size: 11px; color: var(--mol-color-text-secondary, #888); text-align: center; flex-shrink: 0"
  >
    {t('ide.shortcuts.hint', undefined, {
      defaultValue: 'Arrow keys to navigate · Enter to run · Esc to close',
    })}
  </div>
  {#if typeof children === 'function'}{@render children?.()}{:else if children !== undefined && children !== null}{children}{/if}
</Modal>
