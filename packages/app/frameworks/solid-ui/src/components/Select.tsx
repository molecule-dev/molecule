/**
 * Select component.
 *
 * @module
 */

import {
  type Component,
  createEffect,
  createMemo,
  createUniqueId,
  For,
  type JSX,
  Show,
  splitProps,
} from 'solid-js'

import { useTranslation } from '@molecule/app-solid'
import type { SelectOption } from '@molecule/app-ui'
import { fieldLayout, getClassMap } from '@molecule/app-ui'

import type { SelectProps } from '../types.js'
import { fieldDescription, reactDomProps, toStyleProps, type WithRef } from '../utilities/dom.js'
import { createKeyedList } from '../utilities/keyedList.js'
import { renderIcon } from '../utilities/renderIcon.jsx'
import { withDisplayName } from './displayName.js'

/**
 * Props for {@link Select}: the core contract plus the React-style
 * `defaultValue` spelling the uncontrolled path mirrors.
 */
export interface SolidSelectProps<T = string> extends SelectProps<T> {
  /**
   * Initial selection for an uncontrolled select (React's `defaultValue`).
   * Used only while `value` is omitted.
   */
  defaultValue?: T
}

/**
 * Renders one `<option>`. The accessor supplies the latest option for the
 * option's key, so a kept node re-reads its label and disabled state when the
 * options prop is replaced.
 *
 * @param option - The latest option for the rendered key.
 * @returns The rendered option JSX.
 */
const renderOption = (option: () => SelectOption): JSX.Element => (
  <option value={option().value} disabled={option().disabled}>
    {option().label}
  </option>
)

/**
 * Renders one group's options, keyed by `option.value` the way React keys its
 * `<option>` children: an unchanged key keeps the option's DOM node and a
 * reorder moves it.
 *
 * @param props - The group's options, as a reactive accessor.
 * @returns The rendered options JSX.
 */
const KeyedSelectOptions: Component<{ options: () => SelectOption[] }> = (props) => {
  const options = createKeyedList(props.options, (option) => option.value)
  return <For each={options.keys()}>{(key) => renderOption(() => options.get(key)!)}</For>
}

/**
 * Renders the Select component.
 *
 * @param props - The component props.
 * @returns The rendered select JSX.
 */
export const Select = withDisplayName<WithRef<SolidSelectProps<string>, HTMLSelectElement>>(
  (props) => {
    const [local, rest] = splitProps(props, [
      'options',
      'value',
      'defaultValue',
      'onValueChange',
      'size',
      'align',
      'label',
      'labelPosition',
      'multiple',
      'placeholder',
      'error',
      'hint',
      'clearable',
      'className',
      'style',
      'testId',
      'disabled',
      'required',
      'name',
      'id',
      'onChange',
      'aria-invalid',
      'aria-describedby',
    ])

    let selectRef: HTMLSelectElement | undefined

    const cm = getClassMap()
    // A column around the label, the control's row and the message, so the control's margin
    // moves the control on every renderer (the same layout in every framework's kit).
    const field = fieldLayout(cm)
    const { t } = useTranslation()
    // Fall back to a generated id so label htmlFor / aria-describedby never
    // point at `undefined-error` (which also collides across multiple
    // id-less selects on the same page).
    const generatedId = createUniqueId()
    const selectId = (): string =>
      local.id ||
      (local.label || local.error || local.hint ? generatedId : local.name || generatedId)

    // React's `<select>` selection (react-dom's updateOptions): mark the option
    // whose value matches as selected — for a `defaultValue` that also stamps
    // the `selected` attribute (defaultSelected) — falling back to the first
    // NON-DISABLED option when nothing matches (a no-match value never leaves
    // the select with an empty selection). A select's selected option cannot be
    // set before its <option> children exist, so apply it after render (React
    // applies it in the commit, after children mount).
    const applySelectValue = (raw: unknown, defaultSelected: boolean): void => {
      if (!selectRef) return
      const wanted = String(raw)
      for (const option of Array.from(selectRef.options)) {
        if (option.value === wanted) {
          option.selected = true
          if (defaultSelected) option.defaultSelected = true
          return
        }
      }
      for (const option of Array.from(selectRef.options)) {
        if (!option.disabled) {
          option.selected = true
          return
        }
      }
    }

    createEffect(() => {
      const value = local.value
      const defaultValue = local.defaultValue
      if (value !== undefined) applySelectValue(value, false)
      else if (defaultValue !== undefined) applySelectValue(defaultValue, true)
    })

    const isMultiple = (): boolean => !!local.multiple
    const isInsideLabel = (): boolean =>
      !!local.label && local.labelPosition !== 'outside' && !isMultiple()
    const isOutsideLabel = (): boolean => !!local.label && !isInsideLabel()

    const selectClasses = (): string =>
      cm.cn(
        cm.select({
          error: !!local.error,
          size: local.size ?? 'md',
          align: local.align,
          hasLabel: isInsideLabel(),
          multiple: isMultiple(),
        }),
        cm.selectNative,
        !isMultiple() && local.align !== 'center' && cm.inputPadRight,
        local.className,
      )

    // The clearable "no selection" option shares value="" with the
    // placeholder option — rendering both produced two <option value="">
    // entries in the same <select>. Suppress the redundant one; the
    // placeholder already serves as the clear target.
    const showClearOption = (): boolean => !!(local.clearable && !local.placeholder)

    const handleChange: NonNullable<SelectProps['onChange']> = (event) => {
      local.onChange?.(event)
      local.onValueChange?.(event.target.value)
      // A controlled select restores the prop value after the event when the
      // caller does not adopt the picked one.
      if (local.value !== undefined) applySelectValue(local.value, false)
    }

    // Groups the options by their `group`, in each group's first-appearance
    // order — React reduces the options into an object keyed by group and
    // renders `Object.entries` of it.
    const groupedOptions = createMemo(() => {
      const grouped = new Map<string, SelectOption[]>()
      for (const option of local.options) {
        const group = option.group || ''
        const list = grouped.get(group)
        if (list) list.push(option)
        else grouped.set(group, [option])
      }
      return [...grouped.entries()]
    })

    // React's flat branch: the only group is the unnamed one. A boolean, so a
    // plain options update (still flat) does not re-render the option region —
    // the keyed `<For>`s inside handle that while keeping the option nodes.
    const isFlat = createMemo(() => {
      const groups = groupedOptions()
      return groups.length === 1 && groups[0]![0] === ''
    })

    const optionsOfGroup = (group: string): SelectOption[] =>
      groupedOptions().find(([name]) => name === group)?.[1] ?? []

    // The optgroups, keyed by group name the way React keys `<optgroup>`; an
    // unchanged group keeps its node and its options keep theirs.
    const groups = createKeyedList(
      () => groupedOptions(),
      ([group]) => group,
    )

    const renderOptions = (): JSX.Element => {
      if (isFlat()) {
        // No groups, render flat options
        return <KeyedSelectOptions options={() => optionsOfGroup('')} />
      }

      // Render grouped options; a trailing unnamed group renders its options bare
      return (
        <For each={groups.keys()}>
          {(group) =>
            group === '' ? (
              <KeyedSelectOptions options={() => optionsOfGroup(group)} />
            ) : (
              <optgroup label={group}>
                <KeyedSelectOptions options={() => optionsOfGroup(group)} />
              </optgroup>
            )
          }
        </For>
      )
    }

    return (
      <div class={field.root}>
        <Show when={isOutsideLabel()}>
          <label
            for={selectId()}
            class={cm.cn(cm.label({ required: !!local.required }), cm.labelBlock)}
          >
            {local.label}
          </label>
        </Show>
        <div class={field.inner}>
          <select
            ref={(el) => {
              selectRef = el
            }}
            id={selectId()}
            name={local.name}
            multiple={local.multiple}
            disabled={local.disabled}
            required={local.required}
            aria-invalid={!!local.error || (local['aria-invalid'] ?? false)}
            aria-describedby={fieldDescription(
              local['aria-describedby'],
              local.error ? `${selectId()}-error` : local.hint ? `${selectId()}-hint` : undefined,
            )}
            class={selectClasses()}
            style={toStyleProps(local.style)}
            data-testid={local.testId}
            onChange={handleChange}
            {...reactDomProps(rest)}
          >
            <Show when={local.placeholder}>
              <option value="" disabled>
                {local.placeholder}
              </option>
            </Show>
            <Show when={showClearOption()}>
              <option value="">{t('ui.select.clear', undefined, { defaultValue: '--' })}</option>
            </Show>
            {renderOptions()}
          </select>
          <Show when={isInsideLabel()}>
            <label
              for={selectId()}
              class={cm.cn(
                cm.fieldLabelInside({
                  size: local.size ?? 'md',
                  required: !!local.required,
                  error: !!local.error,
                }),
                local.align !== 'center' && cm.inputPadRight,
                local.align === 'center' && cm.textCenter,
                local.align === 'right' && cm.textRight,
              )}
            >
              {local.label}
            </label>
          </Show>
          <Show when={!isMultiple()}>
            {/* Chevron rendered as a real inline SVG (not a CSS backgroundImage
              data URI baked with a literal hex color) so it resolves
              `currentColor` from `cm.textMuted` and tracks the active theme,
              matching Input's rightElement icon treatment. `pointerEvents:
              'none'` is inline because it fills a gap ClassMap's
              `inputRightElement` doesn't address (that token is also used
              to host a real clickable clear-button elsewhere) — without it
              this purely decorative, absolutely-positioned overlay would
              swallow clicks on the select's own chevron-sized hit area. */}
            <div
              class={cm.cn(cm.inputRightElement, isInsideLabel() && cm.inputAdornmentLabeled)}
              style={{ 'pointer-events': 'none' }}
            >
              {renderIcon('chevron-down', cm.cn(cm.iconSm, cm.textMuted))}
            </div>
          </Show>
        </div>
        <Show when={local.error}>
          <p id={`${selectId()}-error`} class={cm.formError}>
            {local.error}
          </p>
        </Show>
        <Show when={local.hint && !local.error}>
          <p id={`${selectId()}-hint`} class={cm.formHint}>
            {local.hint}
          </p>
        </Show>
      </div>
    )
  },
  'Select',
)
