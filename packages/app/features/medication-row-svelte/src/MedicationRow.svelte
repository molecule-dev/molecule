<!--
  MedicationRow: the Svelte counterpart of
  `@molecule/app-medication-row-react`'s `MedicationRow` — drug name +
  dosage/form, instructions, prescriber, days-of-supply and refills-remaining
  readouts, optional pill-color dot and right-side actions. Same props, same
  ClassMap tokens, same DOM for the same input. Node props (`name`, `dosage`,
  `form`, `instructions`, `prescriber`, `actions`) are snippets, or plain
  strings.
-->
<script lang="ts">
  import { ContentOrElse, PresentWhileContent, useTranslation } from '@molecule/app-svelte'
  import { getClassMap } from '@molecule/app-ui'
  import { Card, reactStyle } from '@molecule/app-ui-svelte'

  import type { MedicationRowProps } from './types.js'

  let {
    children,
    name,
    dosage,
    form,
    color,
    instructions,
    prescriber,
    supplyDays,
    refills,
    actions,
    className,
  }: MedicationRowProps = $props()

  const { t } = useTranslation()

  const cm = $derived(getClassMap())
  const prescribedBy = $derived(t('medication.prescribedBy', {}, { defaultValue: 'Prescribed by' }))
  const supplyText = $derived(
    t('medication.supplyDays', { days: supplyDays ?? 0 }, { defaultValue: '{{days}} day supply' }),
  )
  const refillsText = $derived(
    t('medication.refills', { refills: refills ?? 0 }, { defaultValue: '{{refills}} refills' }),
  )

  // Track snippet presence so empty snippets match React's `slot(...) != null`.
  let composedSnippetPresent = $state<boolean>()
  let namePresent = $state<boolean>()
  let dosagePresent = $state<boolean>()
  let formPresent = $state<boolean>()
  let instructionsPresent = $state<boolean>()
  let prescriberPresent = $state<boolean>()

  const hasField = (value: MedicationRowProps['name'], present?: boolean): boolean =>
    typeof value === 'function' ? present !== false : value != null && value !== ''
  const hasChildren = $derived(hasField(children, composedSnippetPresent))
  const hasLegacyBody = $derived(
    hasField(name, namePresent) ||
      hasField(dosage, dosagePresent) ||
      hasField(form, formPresent) ||
      hasField(instructions, instructionsPresent) ||
      hasField(prescriber, prescriberPresent) ||
      supplyDays !== undefined ||
      refills !== undefined,
  )
  const showLegacyBody = $derived(!hasChildren || hasLegacyBody)
</script>

<Card {className}>
  <div class={cm.flex({ align: 'start', gap: 'md' })}>
    {#if color}
      <span
        aria-hidden="true"
        class={cm.cn(cm.shrink0, cm.roundedFull)}
        use:reactStyle={{ width: '24px', height: '24px', background: color }}
      ></span>
    {/if}
    {#if !hasChildren || name != null || dosage != null || form != null || instructions != null || prescriber != null || supplyDays !== undefined || refills !== undefined}
      <PresentWhileContent present={showLegacyBody} class={cm.cn(cm.flex1, cm.stack(1))}>
        <header class={cm.flex({ align: 'baseline', gap: 'sm', wrap: 'wrap' })}>
          <h3 class={cm.cn(cm.textSize('base'), cm.fontWeight('bold'))}>
            {#if typeof name === 'function'}<ContentOrElse bind:present={namePresent}
                >{@render name?.()}</ContentOrElse
              >{:else}{name}{/if}
          </h3>
          {#if dosage}
            {#if typeof dosage === 'function'}
              <PresentWhileContent
                tag="span"
                class={cm.cn(cm.textSize('sm'), cm.fontWeight('medium'))}
                present={dosagePresent}
                ><ContentOrElse bind:present={dosagePresent}>{@render dosage?.()}</ContentOrElse
                ></PresentWhileContent
              >
            {:else}
              <span class={cm.cn(cm.textSize('sm'), cm.fontWeight('medium'))}>{dosage}</span>
            {/if}
          {/if}
          {#if form}
            {#if typeof form === 'function'}
              <PresentWhileContent tag="span" class={cm.textSize('xs')} present={formPresent}
                ><ContentOrElse bind:present={formPresent}>{@render form?.()}</ContentOrElse
                ></PresentWhileContent
              >
            {:else}
              <span class={cm.textSize('xs')}>{form}</span>
            {/if}
          {/if}
        </header>
        {#if instructions}
          {#if typeof instructions === 'function'}
            <PresentWhileContent tag="p" class={cm.textSize('sm')} present={instructionsPresent}
              ><ContentOrElse bind:present={instructionsPresent}
                >{@render instructions?.()}</ContentOrElse
              ></PresentWhileContent
            >
          {:else}
            <p class={cm.textSize('sm')}>{instructions}</p>
          {/if}
        {/if}
        <div class={cm.flex({ align: 'center', gap: 'sm', wrap: 'wrap' })}>
          {#if prescriber}
            {#if typeof prescriber === 'function'}
              <PresentWhileContent tag="span" class={cm.textSize('xs')} present={prescriberPresent}
                >{prescribedBy}
                <ContentOrElse bind:present={prescriberPresent}
                  >{@render prescriber?.()}</ContentOrElse
                ></PresentWhileContent
              >
            {:else}
              <span class={cm.textSize('xs')}>{prescribedBy} {prescriber}</span>
            {/if}
          {/if}
          {#if supplyDays !== undefined}
            <span class={cm.cn(cm.textSize('xs'), cm.fontWeight('semibold'))}>· {supplyText}</span>
          {/if}
          {#if refills !== undefined}
            <span class={cm.textSize('xs')}>· {refillsText}</span>
          {/if}
        </div>
      </PresentWhileContent>
    {/if}
    {#if actions}
      <PresentWhileContent class={cm.shrink0}>{@render actions?.()}</PresentWhileContent>
    {/if}
    {#if typeof children === 'function'}<ContentOrElse bind:present={composedSnippetPresent}
        >{@render children?.()}</ContentOrElse
      >{:else if children !== undefined && children !== null}{children}{/if}
  </div>
</Card>
