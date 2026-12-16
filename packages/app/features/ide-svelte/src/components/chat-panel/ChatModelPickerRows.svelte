<!--
  The model picker's rows and processing-region dropdown — React's render
  section "minWidth:0 + ellipsis so a long label yields to the…": the rows the
  `/model` picker lists (with the inline "Older models" disclosure), each row's
  provider, current/Pro/free-in pill, description, context/out/usage/peak/cutoff
  details and capability badges, and the fixed-position menu of a model's
  available processing regions.

  The row and its region control are SIBLINGS inside a positioning wrapper: the
  pill is a control, and a control cannot sit inside the row button (axe
  `nested-interactive`), so it overlays the row's bottom-right from the wrapper
  instead. Every row's pre-render data (badges, lock reason, rate, region pill)
  comes from the framework-neutral `modelPickerRowView`; nothing here re-derives
  it.

  View only: the open picker, the catalog, the row lists, the sort and the region
  menu come from the slices through `ctx`.
-->
<script lang="ts">
  import type { AppModelDefinition } from '@molecule/app-ai-models'
  import { formatTokenCount } from '@molecule/app-ai-models'
  import type { ModelPickerRowView } from '@molecule/app-ide-panel-logic/panels'
  import {
    MODEL_REGION_FLAGS,
    modelHasPeakPricing,
    modelPeakWindowLabels,
    modelPickerRowView,
    modelRegionLabel,
    modelUsageRate,
  } from '@molecule/app-ide-panel-logic/panels'
  import { Tooltip } from '@molecule/app-ui-svelte'

  import { styleText } from '../../parts/inline-style.js'
  import Icon from '../Icon.svelte'
  import type { ChatContext } from './context.svelte.js'
  import RegionFlag from './RegionFlag.svelte'

  /** The section's shared context. */
  let { ctx }: { ctx: ChatContext } = $props()

  /**
   * Selects (or announces the lock reason for) a model row.
   *
   * @param model - The clicked model definition.
   * @param row - Its pre-computed row view.
   * @param mode - The picker's active mode.
   */
  function selectModelRow(
    model: AppModelDefinition,
    row: ModelPickerRowView,
    mode: string | undefined,
  ): void {
    const { lockReason, usableMode } = row
    if (lockReason === 'paid') {
      ctx.composer.setModelPicker(null)
      ctx.renderHandlers.stableSetInputValue('')
      ctx.renderHandlers.stableAddSystemCard(
        ctx.env.t(
          'ide.chat.modelUpgradeRequired',
          { model: model.label },
          {
            defaultValue: '{{model}} is available on Pro. Upgrade to access all models.',
          },
        ),
        // Host owns the upgrade/sign-in button(s) (its routes/copy).
        { action: ctx.props.buildUpgradeCta?.({}) ?? undefined },
      )
    } else if (lockReason === 'mode') {
      // Free-usable in a DIFFERENT mode — a plain one-liner, never
      // the paid-upgrade pitch.
      ctx.composer.setModelPicker(null)
      ctx.renderHandlers.stableSetInputValue('')
      ctx.renderHandlers.stableAddSystemCard(
        usableMode === 'plan'
          ? ctx.env.t('ide.chat.modeOnlyPlan', undefined, {
              defaultValue: 'On the free plan, this model is used in plan mode.',
            })
          : usableMode === 'execute'
            ? ctx.env.t('ide.chat.modeOnlyExecute', undefined, {
                defaultValue: 'On the free plan, this model is used in execute mode.',
              })
            : ctx.env.t('ide.chat.modeOnlyCommit', undefined, {
                defaultValue:
                  'On the free plan, this model is used for commit messages and compaction.',
              }),
      )
    } else {
      void ctx.renderHandlers.stableSelectModel(model.id, model.label, mode as never)
    }
  }
</script>

{#snippet regionTrigger(model: AppModelDefinition, row: ModelPickerRowView, menuOpen: boolean)}
  <!-- The trigger is built once so the Tooltip wrap can be dropped while the
       menu is open (the menu replaces it — stacking a hover tooltip on an open
       menu is noise). The role and tabindex are conditional (only a changeable
       region is interactive), which the a11y check cannot see. -->
  <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
  <span
    role={row.regionPill.interactive ? 'button' : undefined}
    tabindex={row.regionPill.interactive ? 0 : undefined}
    aria-label={row.regionPill.hint}
    aria-haspopup={row.regionPill.interactive ? 'menu' : undefined}
    aria-expanded={row.regionPill.interactive ? menuOpen : undefined}
    data-mol-id={`model-region-${model.id}`}
    onclick={(event) => {
      event.stopPropagation()
      if (!row.regionPill.interactive) return
      ctx.pickers.toggleRegionMenu(model.id, event.currentTarget)
    }}
    onkeydown={(event) => {
      if (!row.regionPill.interactive) return
      if (event.key === 'Enter' || event.key === ' ') {
        event.stopPropagation()
        event.preventDefault()
        ctx.pickers.toggleRegionMenu(model.id, event.currentTarget)
      } else if (event.key === 'Escape' && menuOpen) {
        event.stopPropagation()
        ctx.pickers.setRegionMenu(null)
      }
    }}
    onmouseenter={(event) => {
      // Hover affordance beyond the tooltip (same imperative idiom as the row
      // button's own hover background).
      if (row.regionPill.interactive) {
        event.currentTarget.style.background = 'rgba(128,128,128,0.25)'
      }
    }}
    onmouseleave={(event) => {
      event.currentTarget.style.background = menuOpen ? 'rgba(128,128,128,0.25)' : 'transparent'
    }}
    use:styleText={`display: inline-flex; align-items: center; gap: 4px; padding: ${
      row.regionPill.interactive ? '1px 7px' : '1px 4px'
    }; border-radius: ${row.regionPill.interactive ? '999px' : '4px'}; border: ${
      row.regionPill.interactive ? '1px solid rgba(128,128,128,0.22)' : 'none'
    }; background: ${
      menuOpen ? 'rgba(128,128,128,0.25)' : 'transparent'
    }; cursor: ${row.regionPill.interactive ? 'pointer' : 'default'}`}
  >
    {#if row.regionPill.interactive}
      <Icon name="chevron-down" size={10} aria-hidden="true" className={ctx.env.cm.textMuted} />
    {/if}
    <span class={ctx.env.cm.textMuted} style="font-size: 10px; line-height: 14px">
      {row.regionPill.label}
    </span>
    <!-- Rectangular flag from the bonded flag set, sized to the capability
         pills' 14px height. -->
    <RegionFlag
      code={MODEL_REGION_FLAGS[row.regionPill.region] ?? row.regionPill.region}
      height={14}
    />
  </span>
{/snippet}

{#if ctx.composer.modelPicker}
  {@const picker = ctx.composer.modelPicker}
  {#if ctx.models.modelsLoading}
    <div
      class={ctx.env.cm.cn(ctx.env.cm.textSize('sm'), ctx.env.cm.textMuted)}
      style="padding: 12px"
    >
      {ctx.env.t('ide.chat.modelsLoading', undefined, { defaultValue: 'Loading models…' })}
    </div>
  {:else}
    <div style="overflow-y: auto; flex: 1">
      {#each ctx.pickers.visibleModels as model, idx (model.id)}
        {@const isDeprecatedRow = idx >= ctx.pickers.currentModels.length}
        {@const dividerBefore =
          idx === ctx.pickers.currentModels.length && ctx.pickers.deprecatedModels.length > 0}
        {@const row = modelPickerRowView({
          model,
          isLight: ctx.env.isLight,
          isFreeTier: ctx.models.isFreeTier,
          mode: picker.mode,
          models: ctx.models.AVAILABLE_MODELS,
          serverDefaults: ctx.models.serverModelDefaults,
          freeTierModel: ctx.models.FREE_TIER_MODEL,
          modelRegion: ctx.pickers.effectiveModelRegion(model),
          t: ctx.env.t,
        })}
        {@const regionMenu = ctx.pickers.regionMenu}
        {@const menuOpen = regionMenu?.modelId === model.id}
        {@const hasPeak = !row.isCustom && modelHasPeakPricing(model, row.modelRegion)}
        {@const peakSeparator = ' · '}
        {@const peakStyle =
          row.peakNow > 1 ? `color: ${row.priceColor}; opacity: 1` : 'opacity: 0.8'}
        {#if dividerBefore}
          <button
            type="button"
            onclick={() => ctx.pickers.setShowDeprecated((s) => !s)}
            class={ctx.env.cm.cn(
              ctx.env.cm.textSize('xs'),
              ctx.env.cm.textMuted,
              ctx.env.cm.w('full'),
            )}
            style="padding: 8px 12px; border: none; border-top: 1px solid rgba(128,128,128,0.14); background: rgba(128,128,128,0.05); font-weight: 500; cursor: pointer; text-align: left"
          >
            {ctx.env.t(
              'ide.chat.olderModelsCollapse',
              { count: ctx.pickers.deprecatedModels.length },
              { defaultValue: 'Older models ⌃ ({{count}})' },
            )}
          </button>
        {/if}
        <!-- Hover background only; selection lives on the row button and bottom bar. -->
        <!-- svelte-ignore a11y_no_static_element_interactions -->
        <div
          onmouseenter={(event) => {
            if (!row.locked)
              event.currentTarget.style.background =
                idx === picker.selectedIdx
                  ? 'color-mix(in srgb, var(--mol-color-primary, #6366f1) 14%, transparent)'
                  : 'rgba(128,128,128,0.12)'
          }}
          onmouseleave={(event) => {
            event.currentTarget.style.background =
              idx === picker.selectedIdx && !row.locked
                ? 'color-mix(in srgb, var(--mol-color-primary, #6366f1) 14%, transparent)'
                : 'transparent'
          }}
          class={ctx.env.cm.cn(ctx.env.cm.w('full'), ctx.env.cm.accentCard({ tone: 'custom' }))}
          use:styleText={`position: relative; padding-left: 0px; --mol-accent: ${row.accent}; border-top: 1px solid rgba(128,128,128,0.12); opacity: ${
            row.locked ? 0.45 : isDeprecatedRow ? 0.72 : 1
          }; background: ${
            idx === picker.selectedIdx && !row.locked
              ? 'color-mix(in srgb, var(--mol-color-primary, #6366f1) 14%, transparent)'
              : 'transparent'
          }`}
        >
          <button
            type="button"
            onclick={() => selectModelRow(model, row, picker.mode)}
            class={ctx.env.cm.w('full')}
            use:styleText={`display: flex; flex-direction: column; align-items: flex-start; gap: 3px; padding: ${
              row.regionPill.show ? '9px 12px 4px 30px' : '9px 12px 9px 30px'
            }; border: none; background: transparent; cursor: ${
              row.locked ? 'default' : 'pointer'
            }; color: inherit; text-align: left; font-size: 13px`}
          >
            <div style="display: flex; align-items: center; gap: 6px; width: 100%">
              <!-- minWidth:0 + ellipsis so a long label yields to the
                   right-aligned current/lock pill instead of pushing it past a
                   narrow (390px) pane's edge. -->
              <span
                class={ctx.env.cm.fontWeight('semibold')}
                style="min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap"
              >
                {model.label}
              </span>
              <span
                style="font-size: 10px; font-weight: 500; color: {row.accent}; background: color-mix(in srgb, {row.accent} 12%, transparent); border: 1px solid color-mix(in srgb, {row.accent} 30%, transparent); padding: 0px 6px; border-radius: 999px; line-height: 16px; flex-shrink: 0"
              >
                {model.provider}
              </span>
              {#if model.id === ctx.pickers.currentPickerModelId}
                <span
                  data-mol-id={`model-current-${model.id}`}
                  class={ctx.env.cm.fontWeight('medium')}
                  style="margin-left: auto; font-size: 10px; color: var(--mol-color-primary, #6366f1); background: color-mix(in srgb, var(--mol-color-primary, #6366f1) 16%, transparent); border: 1px solid color-mix(in srgb, var(--mol-color-primary, #6366f1) 42%, transparent); padding: 1px 7px; border-radius: 999px"
                >
                  {ctx.env.t('ide.chat.currentBadge', undefined, { defaultValue: 'current' })}
                </span>
              {/if}
              {#if row.lockReason === 'paid'}
                <span
                  style="font-size: 10px; font-weight: 500; margin-left: auto; background: rgba(128,128,128,0.18); padding: 1px 7px; border-radius: 999px"
                >
                  {ctx.env.t('ide.chat.proRequired', undefined, { defaultValue: 'Pro' })}
                </span>
              {/if}
              <!-- Free-tier model locked here only because it belongs to a
                   DIFFERENT mode — a muted "free in <mode>" pill, never the
                   paid "Pro" claim. -->
              {#if row.lockReason === 'mode'}
                <span
                  class={ctx.env.cm.textMuted}
                  style="font-size: 10px; font-weight: 500; margin-left: auto; background: rgba(128,128,128,0.18); padding: 1px 7px; border-radius: 999px"
                >
                  {row.freeInLabel}
                </span>
              {/if}
            </div>
            <span style="font-size: 12px; opacity: 0.75; line-height: 1.4">{model.description}</span
            >
            <span style="font-size: 11px; opacity: 0.72; font-variant-numeric: tabular-nums"
              >{`${formatTokenCount(model.contextWindow)} ctx · ${formatTokenCount(model.maxOutputTokens)} out · `}{#if row.isCustom}<span
                  title={ctx.env.t('ide.chat.models.usageRateYourKeyHint', undefined, {
                    defaultValue: 'Billed to your own provider key, not your plan.',
                  })}
                  >{ctx.env.t('ide.chat.models.usageRateYourKey', undefined, {
                    defaultValue: 'your key',
                  })}</span
                >{:else}<span
                  style="color: {row.priceColor}"
                  title={ctx.env.t('ide.chat.models.usageRateHint', undefined, {
                    defaultValue:
                      'How fast this model uses your AI allowance, relative to the most economical model',
                  })}
                  >{ctx.env.t(
                    'ide.chat.models.usageRateValue',
                    { rate: row.usageRate },
                    { defaultValue: '×{{rate}} usage' },
                  )}</span
                >{/if}{#if hasPeak}{peakSeparator}<span
                  style={peakStyle}
                  title={ctx.env.t(
                    'ide.chat.models.peakHint',
                    {
                      multiplier: model.peakPricing?.multiplier ?? 2,
                      windows: modelPeakWindowLabels(model).join(', '),
                    },
                    {
                      defaultValue:
                        'This model costs ×{{multiplier}} between {{windows}}. It is the normal rate the rest of the day.',
                    },
                  )}
                  >{row.peakNow > 1
                    ? ctx.env.t(
                        'ide.chat.models.peakNow',
                        { multiplier: model.peakPricing?.multiplier ?? 2 },
                        { defaultValue: 'peak ×{{multiplier}} now' },
                      )
                    : ctx.env.t(
                        'ide.chat.models.peakLater',
                        { multiplier: model.peakPricing?.multiplier ?? 2 },
                        { defaultValue: '×{{multiplier}} at peak hours' },
                      )}</span
                >{/if}{#if model.knowledgeCutoff}{` · ${model.knowledgeCutoff}`}{/if}</span
            >
            {#if !row.regionPill.show && row.badges.length > 0}
              <span
                style="display: flex; gap: 4px; flex-wrap: wrap; align-items: center; margin-top: 2px; width: 100%"
              >
                {#each row.badges as b (b.label)}
                  <span
                    style="font-size: 10px; font-weight: 500; color: {b.fg}; background: {b.bg}; padding: 1px 7px; border-radius: 999px"
                  >
                    {b.label}
                  </span>
                {/each}
              </span>
            {/if}
          </button>
          <!-- Bottom badges + processing-region bar in normal flex flow below
               the row button (so the region control is never nested in
               `<button>` and never overlaps metrics or capability badges). -->
          {#if row.regionPill.show}
            <div
              role="presentation"
              onclick={() => selectModelRow(model, row, picker.mode)}
              use:styleText={`display: flex; gap: 4px; flex-wrap: wrap; align-items: center; padding: 0 12px 9px 30px; cursor: ${
                row.locked ? 'default' : 'pointer'
              }`}
            >
              {#each row.badges as b (b.label)}
                <span
                  style="font-size: 10px; font-weight: 500; color: {b.fg}; background: {b.bg}; padding: 1px 7px; border-radius: 999px"
                >
                  {b.label}
                </span>
              {/each}
              <span style="margin-left: auto">
                {#if menuOpen}
                  {@render regionTrigger(model, row, true)}
                {:else}
                  <Tooltip content={row.regionPill.hint} placement="top">
                    {@render regionTrigger(model, row, false)}
                  </Tooltip>
                {/if}
                <!-- The menu opens BELOW the trigger at fixed viewport coords
                     (right edges aligned) so the picker's scroll container can't
                     clip it; scroll/resize close it (see the pickers effect). -->
                {#if menuOpen && regionMenu}
                  <span
                    role="menu"
                    aria-label={ctx.env.t('ide.chat.model.regionMenuLabel', undefined, {
                      defaultValue: 'Processing region',
                    })}
                    class={ctx.env.cm.cn(ctx.env.cm.surface, ctx.env.cm.borderAll)}
                    style="position: fixed; top: {regionMenu.top}px; right: {regionMenu.right}px; border-radius: 6px; box-shadow: 0 4px 12px rgba(0,0,0,0.3); z-index: 130; display: flex; flex-direction: column; min-width: 112px; padding: 2px"
                  >
                    {#each row.regionPill.options as r (r)}
                      {@const active = r === row.regionPill.region}
                      <span
                        role="menuitemradio"
                        aria-checked={active}
                        tabindex={0}
                        data-mol-id={`model-region-${model.id}-${r}`}
                        onclick={(event) => {
                          event.stopPropagation()
                          // Read before closing: `active` is a `{@const}` of the menu's `{#if}`.
                          const changed = !active
                          ctx.pickers.setRegionMenu(null)
                          if (changed) void ctx.renderHandlers.stableSetModelRegion(model.id, r)
                        }}
                        onkeydown={(event) => {
                          if (event.key === 'Enter' || event.key === ' ') {
                            event.stopPropagation()
                            event.preventDefault()
                            const changed = !active
                            ctx.pickers.setRegionMenu(null)
                            if (changed) void ctx.renderHandlers.stableSetModelRegion(model.id, r)
                          }
                        }}
                        onmouseenter={(event) => {
                          if (!active)
                            event.currentTarget.style.background = 'rgba(128,128,128,0.15)'
                        }}
                        onmouseleave={(event) => {
                          event.currentTarget.style.background = active
                            ? 'color-mix(in srgb, var(--mol-color-primary, #6366f1) 16%, transparent)'
                            : 'transparent'
                        }}
                        class={active ? ctx.env.cm.fontWeight('medium') : undefined}
                        use:styleText={`display: flex; align-items: center; gap: 6px; padding: 4px 8px; border-radius: 4px; cursor: ${
                          active ? 'default' : 'pointer'
                        }; font-size: 11px; white-space: nowrap; background: ${
                          active
                            ? 'color-mix(in srgb, var(--mol-color-primary, #6366f1) 16%, transparent)'
                            : 'transparent'
                        }; color: ${active ? 'var(--mol-color-primary, #6366f1)' : 'inherit'}`}
                      >
                        <RegionFlag code={MODEL_REGION_FLAGS[r] ?? r} height={12} />
                        <span>{modelRegionLabel(ctx.env.t, r)}</span>
                        <span
                          class={active ? undefined : ctx.env.cm.textMuted}
                          style="font-size: 10px"
                        >
                          ({ctx.env.t(
                            'ide.chat.models.usageRateMultiplier',
                            { rate: modelUsageRate(model, ctx.models.AVAILABLE_MODELS, r) },
                            { defaultValue: '×{{rate}}' },
                          )})
                        </span>
                      </span>
                    {/each}
                  </span>
                {/if}
              </span>
            </div>
          {/if}
        </div>
      {/each}
      {#if !ctx.pickers.showDeprecated && ctx.pickers.deprecatedModels.length > 0}
        <button
          type="button"
          onclick={() => ctx.pickers.setShowDeprecated(true)}
          class={ctx.env.cm.cn(
            ctx.env.cm.textSize('xs'),
            ctx.env.cm.textMuted,
            ctx.env.cm.w('full'),
          )}
          style="padding: 8px 12px; border: none; border-top: 1px solid rgba(128,128,128,0.14); background: rgba(128,128,128,0.05); font-weight: 500; cursor: pointer; text-align: left"
        >
          {ctx.env.t(
            'ide.chat.olderModelsExpand',
            { count: ctx.pickers.deprecatedModels.length },
            { defaultValue: 'Older models ⌄ ({{count}})' },
          )}
        </button>
      {/if}
    </div>
  {/if}
{/if}
