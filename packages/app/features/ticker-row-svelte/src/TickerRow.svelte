<!--
  TickerRow: the Svelte counterpart of `@molecule/app-ticker-row-react`'s
  `TickerRow` — financial ticker row: symbol + price + change% + optional
  icon, sparkline and meta. Same props (React names), same DOM for the same
  input, and the same i18n keys; the layout and type classes come from the
  ClassMap bond. While `onClick` is set the whole row is clickable through a
  transparent native button laid over it, named by the symbol; the inner
  controls (the `meta` slot) sit above that button and keep their own clicks.
  A native button turns Enter and Space into the same click itself.

  Inline styles go through the `reactStyle` action (CSSOM property setters),
  exactly as React's runtime applies them, so values normalize the same way.
  The change span's children are glued onto one line: it is inline, so a line
  break between them would draw whitespace React does not render.
-->
<script lang="ts">
  import {
    ContentOrElse,
    PresentWhileContent,
    useLocale,
    useTranslation,
  } from '@molecule/app-svelte'
  import { getClassMap } from '@molecule/app-ui'
  import { type CSSStyle, reactStyle } from '@molecule/app-ui-svelte'

  import type { TickerRowProps } from './types.js'

  let {
    children,
    symbol,
    name,
    icon,
    price,
    changePct,
    changeDisplay,
    sparkline,
    meta,
    onClick,
    className,
  }: TickerRowProps = $props()

  /** The id that names the open button (Svelte's `$props.id`), on the symbol. */
  const nameId: string = $props.id()

  const cm = $derived(getClassMap())
  const { t } = useTranslation()
  // Read through `$activeLocale` in the deriveds, so the formatted percentage
  // follows a locale switch (React's `useLocale()`).
  const activeLocale = useLocale()

  let childrenPresent = $state<boolean>()
  let symbolPresent = $state<boolean>()
  let namePresent = $state<boolean>()
  let pricePresent = $state<boolean>()

  const hasField = (value: TickerRowProps['symbol'], present?: boolean): boolean =>
    typeof value === 'function' ? present !== false : value != null && value !== ''

  const clickable = $derived(typeof onClick === 'function')
  const hasChangePct = $derived(changePct !== undefined && Number.isFinite(changePct))
  const positive = $derived(hasChangePct && changePct! > 0)
  const negative = $derived(hasChangePct && changePct! < 0)
  const colorClass = $derived(positive ? cm.textSuccess : negative ? cm.textError : undefined)
  const arrow = $derived(positive ? '▲' : negative ? '▼' : '–')
  // Every `t(…)` runs inside a `$derived`: it reads the i18n version under the
  // hood, so these re-run on a locale switch the way React's render-time `t`
  // calls re-run on a re-render.
  const directionLabel = $derived(
    positive
      ? t('tickerRow.change.up', {}, { defaultValue: 'Up' })
      : negative
        ? t('tickerRow.change.down', {}, { defaultValue: 'Down' })
        : t('tickerRow.change.flat', {}, { defaultValue: 'Unchanged' }),
  )
  const showChange = $derived(changeDisplay !== undefined || hasChangePct)
  const hasChildren = $derived(hasField(children, childrenPresent))
  const hasIdentity = $derived(hasField(symbol, symbolPresent) || hasField(name, namePresent))
  const showIdentity = $derived(!hasChildren || hasIdentity)
  const showPricing = $derived(!hasChildren || hasField(price, pricePresent) || showChange)
  const contentId = $derived(
    clickable && hasChildren && !hasIdentity ? `${nameId}-content` : undefined,
  )
  // React's `changeDisplay ?? Intl…format(changePct / 100)`: a defined display
  // wins, else the percentage in the app's active locale (the pair is never
  // both absent when this renders).
  const formatted = $derived(
    hasChangePct
      ? new Intl.NumberFormat($activeLocale, {
          style: 'percent',
          minimumFractionDigits: 2,
          maximumFractionDigits: 2,
        }).format(changePct! / 100)
      : '',
  )

  /** The open button's native resets (React's transparent-cover style). */
  const openStyle: CSSStyle = {
    background: 'transparent',
    border: 'none',
    padding: '0px',
  }
</script>

<div
  id={contentId}
  class={cm.cn(
    cm.flex({ align: 'center', gap: 'sm' }),
    cm.sp('py', 2),
    onClick ? cm.position('relative') : undefined,
    className,
  )}
>
  {#if clickable}
    <!-- The row's open action: an empty, transparent native button covering
      the whole row (Enter / Space activate it natively), named by the symbol.
      A sibling of the row's other content, not their wrapper. -->
    <button
      type="button"
      aria-labelledby={contentId ?? nameId}
      data-mol-id="ticker-row-open"
      onclick={() => onClick?.()}
      class={cm.cn(cm.position('absolute'), cm.inset0, cm.cursorPointer)}
      use:reactStyle={openStyle}
    ></button>
  {/if}
  {#if icon}
    <PresentWhileContent class={cm.shrink0}>
      {#if typeof icon === 'function'}{@render icon?.()}{:else}{icon}{/if}
    </PresentWhileContent>
  {/if}
  {#if !hasChildren || symbol != null || name != null}
    <PresentWhileContent present={showIdentity} class={cm.cn(cm.flex1, cm.stack(0))}>
      <!-- The id names the open button (React's `aria-labelledby`). -->
      <span
        id={clickable ? nameId : undefined}
        class={cm.cn(cm.textSize('sm'), cm.fontWeight('bold'))}
      >
        {#if typeof symbol === 'function'}<ContentOrElse bind:present={symbolPresent}
            >{@render symbol?.()}</ContentOrElse
          >{:else}{symbol}{/if}
      </span>
      {#if name}
        <span class={cm.textSize('xs')}>
          {#if typeof name === 'function'}<ContentOrElse bind:present={namePresent}
              >{@render name?.()}</ContentOrElse
            >{:else}{name}{/if}
        </span>
      {/if}
    </PresentWhileContent>
  {/if}
  {#if sparkline}
    <PresentWhileContent class={cm.shrink0}>
      {#if typeof sparkline === 'function'}{@render sparkline?.()}{:else}{sparkline}{/if}
    </PresentWhileContent>
  {/if}
  {#if !hasChildren || price != null || showChange}
    <PresentWhileContent present={showPricing} class={cm.cn(cm.textCenter, cm.stack(0))}>
      <span class={cm.cn(cm.textSize('sm'), cm.fontWeight('semibold'))}>
        {#if typeof price === 'function'}<ContentOrElse bind:present={pricePresent}
            >{@render price?.()}</ContentOrElse
          >{:else}{price}{/if}
      </span>
      {#if showChange}
        <span class={cm.cn(cm.textSize('xs'), cm.fontWeight('semibold'), colorClass)}
          ><span aria-hidden="true">{arrow}</span><span class={cm.cn(cm.srOnly)}
            ><!-- The direction in words for screen readers; the arrow is read
            aloud as a glyph otherwise. -->{directionLabel}</span
          >&#32;{#if typeof changeDisplay === 'function'}{@render changeDisplay?.()}{:else}{changeDisplay ??
              formatted}{/if}</span
        >
      {/if}
    </PresentWhileContent>
  {/if}
  {#if meta}
    <!-- Raised above the open button in its positioned wrapper while the row
      is clickable, so a click on its content lands here and keeps its own
      clicks. -->
    <PresentWhileContent
      class={cm.cn(cm.textSize('xs'), cm.shrink0, onClick ? cm.position('relative') : undefined)}
    >
      {#if typeof meta === 'function'}{@render meta?.()}{:else}{meta}{/if}
    </PresentWhileContent>
  {/if}
  {#if typeof children === 'function'}<ContentOrElse bind:present={childrenPresent}
      >{@render children?.()}</ContentOrElse
    >{:else if children !== undefined && children !== null}{children}{/if}
</div>
