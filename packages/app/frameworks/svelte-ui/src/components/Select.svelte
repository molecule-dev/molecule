<!--
  Select: a native select with label, placeholder/clear options, grouped
  options, a real inline chevron and error/hint wiring. onChange fires with
  the native change event; onValueChange receives the selected value.
-->
<script lang="ts">
  import { useTranslation } from '@molecule/app-svelte'
  import { fieldLayout, getClassMap, isFieldChangeEvent } from '@molecule/app-ui'

  import { reactAttrs, withoutEvents } from '../attrs.js'
  import { spreadEvents } from '../dom.js'
  import { enclosingFieldControl, joinDescribedBy, registerFieldControl } from '../field-id.js'
  import { reactStyle } from '../style.js'
  import type { SelectProps } from '../types.js'
  import IconGlyph from './IconGlyph.svelte'

  let {
    ref = $bindable(null),
    options,
    value,
    onValueChange,
    size = 'md',
    align,
    label,
    labelPosition = 'inside',
    multiple,
    placeholder,
    error,
    hint,
    'aria-describedby': description,
    'aria-invalid': invalid,
    clearable,
    className,
    style,
    testId,
    disabled,
    required,
    name,
    id,
    onChange,
    ...rest
  }: SelectProps = $props()

  const { t } = useTranslation()
  const cm = $derived(getClassMap())
  // A column around the label, the control's row and the message, so the control's margin
  // moves the control on every renderer (the same layout in every framework's kit).
  const field = $derived(fieldLayout(cm))
  const generatedId = $props.id()
  const fieldControl = enclosingFieldControl()
  const inField = $derived(!!(ref && fieldControl?.isControl(ref)))
  const selectId = $derived(
    id || (!label && !hint && !error && !inField ? name : undefined) || generatedId,
  )
  const fieldDescribedBy = $derived(inField ? fieldControl?.describedBy() : undefined)
  const fieldInvalid = $derived(inField && !!fieldControl?.invalid())
  const describedByIds = $derived(
    joinDescribedBy(
      description,
      fieldDescribedBy,
      error ? `${selectId}-error` : hint ? `${selectId}-hint` : undefined,
    ),
  )
  const isMultiple = $derived(!!multiple)
  const isInsideLabel = $derived(!!label && labelPosition !== 'outside' && !isMultiple)
  const isOutsideLabel = $derived(!!label && !isInsideLabel)
  const selectClasses = $derived(
    cm.cn(
      cm.select({ error: !!error, size, align, hasLabel: isInsideLabel, multiple: isMultiple }),
      cm.selectNative,
      !isMultiple && align !== 'center' && cm.inputPadRight,
      className,
    ),
  )
  const showClearOption = $derived(clearable && !placeholder)
  const groupedOptions = $derived.by(() => {
    return options.reduce<Record<string, typeof options>>((acc, option) => {
      const group = option.group || ''
      if (!acc[group]) acc[group] = []
      acc[group]!.push(option)
      return acc
    }, {})
  })

  // react-dom never assigns `select.value`; it marks the matching <option>'s
  // `selected` property (and, when nothing matches, the first non-disabled
  // option's), which is what a select with no explicit selection displays
  // anyway. Assigning `select.value` instead would deselect everything on a
  // value no option carries.
  const applyReactSelection = (): void => {
    if (!ref) return
    // Track the rendered option set reactively so re-renders that change it
    // re-mark the selection.
    void groupedOptions
    void placeholder
    void showClearOption
    const multipleFlag = isMultiple
    const nodes = Array.from(ref.options)
    if (multipleFlag) {
      const values = Array.isArray(value) ? value.map(String) : []
      for (const option of nodes) option.selected = values.includes(option.value)
      return
    }
    if (value === undefined || value === null) return
    const text = String(value)
    let fallback: HTMLOptionElement | null = null
    for (const option of nodes) {
      if (option.value === text) {
        option.selected = true
        return
      }
      if (fallback === null && !option.disabled) fallback = option
    }
    if (fallback) fallback.selected = true
  }

  $effect(() => {
    if (value === undefined || value === null) return
    applyReactSelection()
  })

  const handleChange = (e: Event): void => {
    if (!isFieldChangeEvent(e)) return
    onChange?.(e)
    onValueChange?.(e.target.value)
    // A controlled select without a state update keeps its prop value, exactly
    // like react-dom's controlled-select restore after the change event.
    if (value !== undefined && value !== null) applyReactSelection()
  }
</script>

<div class={field.root}>
  {#if isOutsideLabel}
    <label for={selectId} class={cm.cn(cm.label({ required: !!required }), cm.labelBlock)}
      >{label}</label
    >
  {/if}
  <div class={field.inner}>
    <select
      bind:this={ref}
      use:registerFieldControl={fieldControl}
      id={selectId}
      {name}
      multiple={isMultiple || undefined}
      {disabled}
      {required}
      aria-invalid={!!error || fieldInvalid || (invalid ?? false)}
      aria-describedby={describedByIds}
      class={selectClasses}
      use:reactStyle={style}
      data-testid={testId}
      onchange={handleChange}
      {...reactAttrs(withoutEvents(rest))}
      use:spreadEvents={rest}
    >
      {#if placeholder}<option value="" disabled>{placeholder}</option>{/if}
      {#if showClearOption}
        <option value="">{t('ui.select.clear', undefined, { defaultValue: '--' })}</option>
      {/if}
      {#each Object.entries(groupedOptions) as [group, groupOptions] (group)}
        {#if group === ''}
          {#each groupOptions as option (option.value)}
            <option value={option.value} disabled={option.disabled}>{option.label}</option>
          {/each}
        {:else}
          <optgroup label={group}>
            {#each groupOptions as option (option.value)}
              <option value={option.value} disabled={option.disabled}>{option.label}</option>
            {/each}
          </optgroup>
        {/if}
      {/each}
    </select>
    {#if isInsideLabel}
      <label
        for={selectId}
        class={cm.cn(
          cm.fieldLabelInside({ size, required: !!required, error: !!error }),
          align !== 'center' && cm.inputPadRight,
          align === 'center' && cm.textCenter,
          align === 'right' && cm.textRight,
        )}>{label}</label
      >
    {/if}
    {#if !isMultiple}
      <div
        class={cm.cn(cm.inputRightElement, isInsideLabel && cm.inputAdornmentLabeled)}
        use:reactStyle={{ pointerEvents: 'none' }}
      >
        <IconGlyph name="chevron-down" className={cm.cn(cm.iconSm, cm.textMuted)} />
      </div>
    {/if}
  </div>
  {#if error}
    <p id={`${selectId}-error`} class={cm.formError}>{error}</p>
  {/if}
  {#if hint && !error}
    <p id={`${selectId}-hint`} class={cm.formHint}>{hint}</p>
  {/if}
</div>
