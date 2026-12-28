/**
 * Shared web form-submission collector for DOM environments.
 *
 * Collects ordered form entries via `new FormData(form, submitter)` when
 * supported, detects environments that silently drop or reject the second
 * `submitter` argument, and splices the submitter's entry at its exact DOM
 * tree position relative to the form's controls (including extra `dirname`
 * entries from `<input dirname="...">` and `<textarea dirname="...">`).
 *
 * Public types avoid DOM lib globals (`HTMLFormElement`, `Element`) so
 * non-DOM ES2022 consumers importing `@molecule/app-ui` compile with zero
 * DOM-type diagnostics.
 *
 * @module
 */

import type { FormEntries, FormEntryValue, FormSubmitMeta, FormSubmitter } from './elements.js'

/** Ordered form entries plus optional submitter metadata from a web form submission. */
export interface CollectedFormSubmission {
  /** Successful form controls in DOM tree order, including the activated submitter when named. */
  readonly entries: FormEntries
  /** Submission metadata naming the submitter control when it carries a `name` or `value`. */
  readonly meta?: FormSubmitMeta
}

/**
 * Minimal structural shape of a DOM `<form>` element.
 *
 * Keeps `@molecule/app-ui`'s public declarations portable to ES2022 consumers
 * without `lib: ["DOM"]`.
 */
export interface FormSubmissionTarget {
  readonly elements?: ArrayLike<unknown>
  readonly ownerDocument?: unknown
}

/**
 * Minimal structural shape of a form submitter element (`SubmitEvent.submitter`).
 *
 * Keeps `@molecule/app-ui`'s public declarations portable to ES2022 consumers
 * without `lib: ["DOM"]`.
 */
export interface FormSubmitterTarget {
  readonly tagName?: string
  readonly name?: string
  readonly value?: string
  readonly type?: string
  readonly disabled?: boolean
  readonly form?: unknown
}

interface DomOptionLike {
  readonly selected?: boolean
  readonly disabled?: boolean
  readonly parentElement?: DomElementLike | null
}

interface DomElementLike {
  readonly tagName?: string
  readonly name?: string
  readonly value?: string
  readonly type?: string
  readonly dirName?: string
  readonly disabled?: boolean
  readonly checked?: boolean
  readonly files?: ArrayLike<unknown> | null
  readonly options?: ArrayLike<DomOptionLike>
  readonly form?: unknown
  readonly parentElement?: DomElementLike | null
  readonly children?: ArrayLike<DomElementLike>
  getAttribute?(qualifiedName: string): string | null
  hasAttribute?(qualifiedName: string): boolean
  contains?(node: unknown): boolean
  compareDocumentPosition?(other: unknown): number
}

interface DomDocumentLike {
  readonly defaultView?: {
    readonly HTMLElement?: unknown
    readonly Element?: unknown
  } | null
  createElement?(tagName: string): {
    type?: string
    name?: string
    value?: string
    appendChild?(child: unknown): unknown
  }
}

interface DomFormLike extends FormSubmissionTarget {
  readonly ownerDocument?: DomDocumentLike | null
  contains?(node: unknown): boolean
}

type FormDataConstructorLike = new (
  form?: unknown,
  submitter?: unknown,
) => Iterable<readonly [string, FormEntryValue]>

const submitterSupportCache = new WeakMap<FormDataConstructorLike, boolean>()

/**
 * Probe on a detached `<form>` + `<button type="submit">` whether
 * `FormDataCtor` natively supports the 2-argument `new FormData(form, submitter)`
 * constructor (cached per constructor reference). This distinguishes runtimes
 * that silently ignore the 2nd argument from user `formdata` event listeners
 * that deliberately remove or rewrite the submitter entry.
 */
function supportsFormDataSubmitter(
  formDataCtor: FormDataConstructorLike,
  doc: DomDocumentLike | null | undefined,
): boolean | undefined {
  const cached = submitterSupportCache.get(formDataCtor)
  if (cached !== undefined) return cached
  if (!doc || typeof doc.createElement !== 'function') return undefined
  try {
    const probeForm = doc.createElement('form')
    const probeButton = doc.createElement('button')
    probeButton.type = 'submit'
    probeButton.name = '__mol_submitter_probe__'
    probeButton.value = '1'
    probeForm.appendChild?.(probeButton)
    const probeEntries = Array.from(new formDataCtor(probeForm, probeButton))
    const supported = probeEntries.some(([k, v]) => k === '__mol_submitter_probe__' && v === '1')
    submitterSupportCache.set(formDataCtor, supported)
    return supported
  } catch (_error) {
    submitterSupportCache.set(formDataCtor, false)
    return false
  }
}

/** Read `globalThis.FormData` without requiring DOM globals in the public surface. */
function getFormDataConstructor(): FormDataConstructorLike | undefined {
  const ctor = (globalThis as { FormData?: unknown }).FormData
  return typeof ctor === 'function' ? (ctor as FormDataConstructorLike) : undefined
}

/** Check whether an unknown value is a DOM Element from the form's document or global realm. */
function isDomElement(value: unknown, form: DomFormLike | null): value is DomElementLike {
  if (!value || typeof value !== 'object') return false
  const view = form?.ownerDocument?.defaultView
  if (typeof view?.HTMLElement === 'function' && value instanceof view.HTMLElement) return true
  const globalHtmlEl = (globalThis as { HTMLElement?: unknown }).HTMLElement
  if (typeof globalHtmlEl === 'function' && value instanceof globalHtmlEl) return true
  if (typeof view?.Element === 'function' && value instanceof view.Element) return true
  const globalEl = (globalThis as { Element?: unknown }).Element
  if (typeof globalEl === 'function' && value instanceof globalEl) return true
  return false
}

/** Read a control's effective `type` in lowercase. */
function controlType(el: DomElementLike): string {
  if (typeof el.type === 'string') return el.type.toLowerCase()
  const attr = typeof el.getAttribute === 'function' ? el.getAttribute('type') : null
  return (attr ?? '').toLowerCase()
}

/** Read a control's `name` property or attribute. */
function controlName(el: DomElementLike): string {
  if (typeof el.name === 'string') return el.name
  return typeof el.getAttribute === 'function' ? (el.getAttribute('name') ?? '') : ''
}

/** Read a control's `value` property or attribute. */
function controlValue(el: DomElementLike): string {
  if (typeof el.value === 'string') return el.value
  return typeof el.getAttribute === 'function' ? (el.getAttribute('value') ?? '') : ''
}

/** Read a control's `dirname` attribute or `dirName` property when non-empty. */
function controlDirName(el: DomElementLike): string {
  if (typeof el.getAttribute === 'function') {
    const attr = el.getAttribute('dirname')
    if (typeof attr === 'string' && attr.length > 0) return attr
  }
  return typeof el.dirName === 'string' && el.dirName.length > 0 ? el.dirName : ''
}

/** Whether an element is an HTML submit button (`<button type="submit">` or `<input type="submit|image">`). */
function isSubmitButton(el: DomElementLike): boolean {
  const tag = (el.tagName ?? '').toUpperCase()
  if (tag === 'BUTTON') {
    const type = controlType(el)
    return type === '' || type === 'submit'
  }
  if (tag === 'INPUT') {
    const type = controlType(el)
    return type === 'submit' || type === 'image'
  }
  return false
}

/** Whether a form control is disabled directly or via an enclosing disabled `<fieldset>`. */
function isControlDisabled(el: DomElementLike): boolean {
  if (el.disabled === true) return true
  if (typeof el.hasAttribute === 'function' && el.hasAttribute('disabled')) return true
  let parent = el.parentElement ?? null
  let child: DomElementLike = el
  while (parent) {
    if (
      parent.tagName?.toUpperCase() === 'FIELDSET' &&
      (parent.disabled === true ||
        (typeof parent.hasAttribute === 'function' && parent.hasAttribute('disabled')))
    ) {
      let firstLegend: DomElementLike | null = null
      for (const candidate of Array.from(parent.children ?? [])) {
        if (candidate.tagName?.toUpperCase() === 'LEGEND') {
          firstLegend = candidate
          break
        }
      }
      if (!firstLegend || (child !== firstLegend && !firstLegend.contains?.(el))) {
        return true
      }
    }
    child = parent
    parent = parent.parentElement ?? null
  }
  return false
}

/** Whether a submitter element belongs to `form`. */
function isOwnedByForm(el: DomElementLike, form: DomFormLike): boolean {
  if ('form' in el && el.form !== undefined) return el.form === form
  return typeof form.contains === 'function' ? form.contains(el) : false
}

const NON_DIRNAME_INPUT_TYPES = new Set([
  'submit',
  'button',
  'reset',
  'image',
  'checkbox',
  'radio',
  'file',
  'number',
  'range',
  'color',
  'date',
  'datetime-local',
  'month',
  'time',
  'week',
])

interface ExpectedControlEntry {
  readonly name: string
  readonly optionalDirname?: boolean
}

/**
 * List the ordered entry names a single non-submitter control in `form.elements`
 * can contribute to `new FormData(form)` (1-argument form), including any extra
 * `dirname` directionality entry emitted by a named `<input dirname="...">` or
 * `<textarea dirname="...">` per HTML 4.10.21.4.
 */
function expectedEntriesForControl(el: DomElementLike): ExpectedControlEntry[] {
  if (isControlDisabled(el)) return []
  const tag = (el.tagName ?? '').toUpperCase()
  if (tag === 'FIELDSET' || tag === 'BUTTON' || tag === 'OUTPUT' || tag === 'OBJECT') return []

  // Per HTML 4.10.21.4 step 5.5, a non-image control without a non-empty `name`
  // contributes no entries (not even a `dirname` entry).
  const name = controlName(el)
  if (!name) return []
  const entries: ExpectedControlEntry[] = []

  if (tag === 'TEXTAREA') {
    entries.push({ name })
    const dirName = controlDirName(el)
    if (dirName) entries.push({ name: dirName, optionalDirname: true })
    return entries
  }

  if (tag === 'SELECT') {
    for (const option of Array.from(el.options ?? [])) {
      if (!option.selected || option.disabled) continue
      const optgroup = option.parentElement
      if (
        optgroup &&
        optgroup.tagName?.toUpperCase() === 'OPTGROUP' &&
        (optgroup.disabled === true ||
          (typeof optgroup.hasAttribute === 'function' && optgroup.hasAttribute('disabled')))
      ) {
        continue
      }
      entries.push({ name })
    }
    return entries
  }

  if (tag === 'INPUT') {
    const type = controlType(el)
    if (type === 'submit' || type === 'button' || type === 'reset' || type === 'image') return []
    if (type === 'checkbox' || type === 'radio') {
      if (el.checked) entries.push({ name })
      return entries
    }
    if (type === 'file') {
      const count = el.files && el.files.length > 0 ? el.files.length : 1
      for (let i = 0; i < count; i++) entries.push({ name })
      return entries
    }
    entries.push({ name })
    if (!NON_DIRNAME_INPUT_TYPES.has(type)) {
      const dirName = controlDirName(el)
      if (dirName) entries.push({ name: dirName, optionalDirname: true })
    }
    return entries
  }

  return []
}

/**
 * Find the exact index in `baseEntries` (produced by `new FormData(form)`)
 * where `submitter`'s entries belong in DOM tree order.
 */
function findSubmitterInsertIndex(
  form: DomFormLike,
  submitter: DomElementLike,
  baseEntries: ReadonlyArray<readonly [string, FormEntryValue]>,
): number {
  const controls = Array.from(form.elements ?? []).filter(
    (item): item is DomElementLike => Boolean(item) && typeof item === 'object',
  )
  const expectedPerControl = controls.map(expectedEntriesForControl)

  const countLaterRequired = (fromControlIdx: number, entryName: string): number => {
    let count = 0
    for (let i = fromControlIdx + 1; i < expectedPerControl.length; i++) {
      for (const expected of expectedPerControl[i]!) {
        if (!expected.optionalDirname && expected.name === entryName) count += 1
      }
    }
    return count
  }

  const countRemainingInBase = (fromBaseIdx: number, entryName: string): number => {
    let count = 0
    for (let i = fromBaseIdx; i < baseEntries.length; i++) {
      if (baseEntries[i]![0] === entryName) count += 1
    }
    return count
  }

  const advanceCursor = (controlIdx: number, cursor: number): number => {
    const expectedEntries = expectedPerControl[controlIdx]!
    let next = cursor
    for (const expected of expectedEntries) {
      if (next >= baseEntries.length || baseEntries[next]![0] !== expected.name) continue
      if (expected.optionalDirname) {
        const value = baseEntries[next]![1]
        if (value !== 'ltr' && value !== 'rtl') continue
        // Only consume an optional `dirname` slot when `baseEntries` contains more
        // remaining entries with this name than later non-dirname controls require,
        // so DOM runtimes without `dirname` support never consume a later control's entry.
        if (
          countRemainingInBase(next, expected.name) <= countLaterRequired(controlIdx, expected.name)
        ) {
          continue
        }
      }
      next += 1
    }
    return next
  }

  let cursor = 0
  for (let i = 0; i < controls.length; i++) {
    if (controls[i] === submitter) return cursor
    cursor = advanceCursor(i, cursor)
  }

  // Fallback when a custom DOM omits the submitter from form.elements: use document order.
  if (typeof submitter.compareDocumentPosition === 'function') {
    cursor = 0
    for (let i = 0; i < controls.length; i++) {
      const control = controls[i]!
      if (typeof control.compareDocumentPosition === 'function') {
        const pos = control.compareDocumentPosition(submitter)
        // DOCUMENT_POSITION_PRECEDING === 2: submitter comes before control in tree order.
        if ((pos & 2) !== 0) return cursor
      }
      cursor = advanceCursor(i, cursor)
    }
  }

  return baseEntries.length
}

/** Whether another enabled form control in `form.elements` emits an entry named `name`. */
function hasOtherControlWithName(
  form: DomFormLike,
  submitter: DomElementLike,
  name: string,
): boolean {
  for (const item of Array.from(form.elements ?? [])) {
    if (!item || typeof item !== 'object' || item === submitter) continue
    if (expectedEntriesForControl(item as DomElementLike).some((entry) => entry.name === name)) {
      return true
    }
  }
  return false
}

/** Count occurrences of an exact `[name, value]` entry in an entries list. */
function countMatchingEntries(
  entries: ReadonlyArray<readonly [string, FormEntryValue]>,
  name: string,
  value: string,
): number {
  let count = 0
  for (const [k, v] of entries) {
    if (k === name && v === value) count += 1
  }
  return count
}

/**
 * Collect ordered form entries and optional submitter metadata from a submitted
 * HTML form element.
 *
 * Uses `new FormData(form, submitter)` when available, detects DOM
 * implementations (such as older jsdom/happy-dom builds) that silently ignore
 * or reject the second `submitter` argument, and splices the submitter's entry
 * at its true DOM tree position relative to the form's controls. Safe to import
 * and typecheck in non-DOM ES2022 runtimes such as React Native.
 *
 * @param form - The submitted HTML form element, or `null` when unavailable.
 * @param rawSubmitter - The `SubmitEvent.submitter` element, if any.
 * @returns Ordered form entries and optional submitter metadata.
 */
export function collectFormSubmission(
  form: FormSubmissionTarget | null,
  rawSubmitter?: FormSubmitterTarget | null,
): CollectedFormSubmission {
  const domForm = form as DomFormLike | null
  const submitter = isDomElement(rawSubmitter, domForm) ? rawSubmitter : null
  const name = submitter ? controlName(submitter) : ''
  const rawValue = submitter ? controlValue(submitter) : ''
  const hasExplicitValue =
    submitter !== null &&
    typeof submitter.hasAttribute === 'function' &&
    submitter.hasAttribute('value')
  const value = submitter && (rawValue !== '' || hasExplicitValue) ? rawValue : undefined

  const meta: FormSubmitMeta | undefined =
    submitter && (name || value !== undefined)
      ? {
          submitter: {
            ...(name ? { name } : {}),
            ...(value !== undefined ? { value } : {}),
          } satisfies FormSubmitter,
        }
      : undefined

  const FormDataCtor = getFormDataConstructor()
  if (!FormDataCtor) {
    return meta ? { entries: [], meta } : { entries: [] }
  }

  if (!domForm) {
    const entries: Array<readonly [string, FormEntryValue]> = Array.from(new FormDataCtor())
    return meta ? { entries, meta } : { entries }
  }

  const validSubmitter =
    submitter !== null && isSubmitButton(submitter) && isOwnedByForm(submitter, domForm)
  if (!validSubmitter) {
    const entries: Array<readonly [string, FormEntryValue]> = Array.from(new FormDataCtor(domForm))
    return meta ? { entries, meta } : { entries }
  }

  const disabled = isControlDisabled(submitter)
  const isImageInput =
    (submitter.tagName ?? '').toUpperCase() === 'INPUT' && controlType(submitter) === 'image'
  const expectedEntries: Array<readonly [string, FormEntryValue]> = disabled
    ? []
    : isImageInput
      ? name
        ? [
            [`${name}.x`, '0'],
            [`${name}.y`, '0'],
          ]
        : [
            ['x', '0'],
            ['y', '0'],
          ]
      : name
        ? [[name, rawValue]]
        : []

  const spliceSubmitter = (
    baseEntries: Array<readonly [string, FormEntryValue]>,
  ): Array<readonly [string, FormEntryValue]> => {
    if (expectedEntries.length === 0) return baseEntries
    const insertAt = findSubmitterInsertIndex(domForm, submitter, baseEntries)
    const out = baseEntries.slice()
    out.splice(insertAt, 0, ...expectedEntries)
    return out
  }

  const nativeSubmitterSupport = supportsFormDataSubmitter(FormDataCtor, domForm.ownerDocument)
  if (nativeSubmitterSupport === true) {
    // The runtime natively honors `new FormData(form, submitter)`, so preserve
    // its exact result (including submitter entries removed or rewritten by a
    // `formdata` event listener).
    try {
      const entries: Array<readonly [string, FormEntryValue]> = Array.from(
        new FormDataCtor(domForm, submitter),
      )
      return meta ? { entries, meta } : { entries }
    } catch (_error) {
      const entries = spliceSubmitter(Array.from(new FormDataCtor(domForm)))
      return meta ? { entries, meta } : { entries }
    }
  }

  if (nativeSubmitterSupport === false) {
    // The runtime ignores or rejects the 2nd argument: build base entries once
    // (never double-firing `formdata` listeners) and splice in DOM order.
    const entries = spliceSubmitter(Array.from(new FormDataCtor(domForm)))
    return meta ? { entries, meta } : { entries }
  }

  let entries: Array<readonly [string, FormEntryValue]>
  try {
    entries = Array.from(new FormDataCtor(domForm, submitter))
    if (expectedEntries.length > 0) {
      if (isImageInput) {
        const baseEntries = Array.from(new FormDataCtor(domForm))
        if (entries.length <= baseEntries.length) {
          entries = spliceSubmitter(baseEntries)
        }
      } else {
        const twoArgCount = countMatchingEntries(entries, name, rawValue)
        if (twoArgCount === 0) {
          // Silent drop: 2-arg FormData ignored submitter; splice at true DOM order.
          entries = spliceSubmitter(entries)
        } else if (hasOtherControlWithName(domForm, submitter, name)) {
          const baseEntries = Array.from(new FormDataCtor(domForm))
          if (twoArgCount <= countMatchingEntries(baseEntries, name, rawValue)) {
            entries = spliceSubmitter(baseEntries)
          }
        }
      }
    }
  } catch (_error) {
    // Fallback for DOM implementations that throw on 2-argument FormData(form, submitter).
    entries = spliceSubmitter(Array.from(new FormDataCtor(domForm)))
  }

  return meta ? { entries, meta } : { entries }
}
