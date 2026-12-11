import type { ChangeEvent, KeyboardEvent } from 'react'
import { useRef, useState } from 'react'

import { useCommittedRef } from '@molecule/app-react/render'
import type { TextFieldKeyEvent, TextFieldProps } from '@molecule/app-ui'

/** Options for {@link useTagInput}. */
export interface UseTagInputOptions {
  /** Controlled list of tag values. */
  value: string[]
  /** Called whenever the tag list changes. */
  onChange: (next: string[]) => void
  /**
   * Validate/transform an input before adding. Return `null` to reject.
   * Default trims whitespace and rejects empty + duplicate entries.
   */
  normalize?: (raw: string, current: string[]) => string | null
  /** Max tags allowed. When reached, further input is ignored. */
  maxTags?: number
}

/** Props to spread onto the text `<input>` that types new tags. */
export interface TagInputFieldProps {
  /** The draft text. */
  value: string
  /** Updates the draft. */
  onChange: (e: ChangeEvent<HTMLInputElement>) => void
  /** Enter/comma/Tab commit the draft; Backspace on an empty draft removes the last tag. */
  onKeyDown: (e: KeyboardEvent<HTMLInputElement>) => void
  /** Commits a non-empty draft when the field loses focus. */
  onBlur: () => void
}

/** The props to spread onto a renderer-neutral TextField. */
export type TagInputTextFieldProps = Required<
  Pick<TextFieldProps, 'value' | 'onValueChange' | 'onKeyDown' | 'onBlur'>
>

/** What {@link useTagInput} returns. */
export interface UseTagInputResult {
  /** The current draft text. */
  draft: string
  /** Replaces the draft text. */
  setDraft: (next: string) => void
  /** Spread onto your own `<input>`: `<input {...inputProps} placeholder={placeholder} />`. */
  inputProps: TagInputFieldProps
  /** Read directly or destructure for a `<TextField as="input">` on web or device. */
  readonly fieldProps: TagInputTextFieldProps
  /** Normalizes and adds a tag without clearing the draft; returns whether it was added. */
  add: (raw: string) => boolean
  /** Removes the tag at `index`. */
  remove: (index: number) => void
}

/**
 * Default normalization: trims whitespace, rejects empty strings and duplicates.
 * @param raw - The typed text.
 * @param current - The tags already present.
 * @returns The tag to add, or `null` to reject it.
 */
function defaultNormalize(raw: string, current: string[]): string | null {
  const v = raw.trim()
  if (!v) return null
  if (current.includes(v)) return null
  return v
}

/**
 * Tag-entry behavior without markup, for an app whose markup is already
 * decided (a design system, a spec's selectors). Spread `inputProps` onto
 * your own `<input>` and render the tags however you need, calling
 * `remove(i)` from your own remove control. `<TagInput>` is this hook plus
 * default markup.
 *
 * Enter commits the draft and never submits an enclosing form: its default
 * is canceled even when the draft is blank, rejected, or past `maxTags`.
 * Comma and Tab commit a non-empty draft (an empty Tab keeps normal focus
 * traversal); blur commits a non-empty draft; Backspace on an empty draft
 * removes the last tag.
 *
 * @example
 * ```tsx
 * // The app keeps its own markup: the input and the tag list are siblings,
 * // and each tag's remove control is whatever element the design calls for.
 * const { inputProps, remove } = useTagInput({ value: tags, onChange: setTags })
 * return (
 *   <>
 *     <input {...inputProps} placeholder={placeholder} />
 *     <ul>
 *       {tags.map((tag, i) => (
 *         <li key={tag}>
 *           <button type="button" onClick={() => remove(i)}>{removeLabel}</button> {tag}
 *         </li>
 *       ))}
 *     </ul>
 *   </>
 * )
 * ```
 * @param options - The controlled tag list and its rules (see {@link UseTagInputOptions}).
 * @returns The draft, input props and add/remove actions (see {@link UseTagInputResult}).
 */
export function useTagInput({
  value,
  onChange,
  normalize = defaultNormalize,
  maxTags,
}: UseTagInputOptions): UseTagInputResult {
  const [{ draft }, setFieldState] = useState({ draft: '' })
  const draftRef = useRef('')
  const current = useRef({ value, onChange, normalize, maxTags })

  // Reconcile with the committed controlled value before any consumer layout
  // effect can call an action. Event-time updates below stay visible to the
  // next action even when React batches the parent's onChange updates.
  useCommittedRef(current, { value, onChange, normalize, maxTags })

  /**
   * Replaces the draft immediately, including for another action in the same batch.
   * @param next - The new draft text.
   */
  function setDraft(next: string): void {
    draftRef.current = next
    setFieldState({ draft: next })
  }

  /**
   * Records a pending controlled change before notifying the parent.
   * @param next - The next tag list.
   */
  function change(next: string[]): void {
    current.current.value = next
    // Reconcile even when the controlled owner declines this proposal and
    // does not render. Pending tags are only shared within this React batch.
    setFieldState({ draft: draftRef.current })
    current.current.onChange(next)
  }

  /**
   * Normalizes `raw` and appends it when accepted and under `maxTags`.
   * @param raw - The text to add.
   * @returns Whether a tag was added.
   */
  function add(raw: string): boolean {
    const { value: tags, normalize, maxTags } = current.current
    if (maxTags !== undefined && tags.length >= maxTags) return false
    const next = normalize(raw, tags)
    if (next === null) return false
    change([...tags, next])
    return true
  }

  /** Commits the draft (accepted or not) and clears it. */
  function commit(): void {
    const raw = draftRef.current
    setDraft('')
    add(raw)
  }

  /**
   * Enter/comma/Tab commit; Backspace on an empty draft removes the last tag.
   * @param e - The normalized keystroke from the field.
   */
  function onKeyDown(e: TextFieldKeyEvent): void {
    // Enter can confirm an input-method composition before it is a tag delimiter.
    if (e.isComposing) return
    // Leave modified shortcuts (Cmd/Ctrl+, settings, Ctrl+Enter submit, etc.) to the browser/app.
    if (e.ctrlKey || e.metaKey || e.altKey) return
    const draft = draftRef.current
    const tags = current.current.value
    if (e.key === 'Enter') {
      // Always canceled: the browser's implicit submission would otherwise
      // submit the enclosing form while the user is only adding a tag.
      e.preventDefault()
      if (draft.trim()) commit()
    } else if (e.key === ',' || (e.key === 'Tab' && !e.shiftKey)) {
      if (draft.trim()) {
        e.preventDefault()
        commit()
      }
    } else if (e.key === 'Backspace' && draft === '' && tags.length > 0) {
      e.preventDefault()
      change(tags.slice(0, -1))
    }
  }

  const onBlur = (): void => {
    if (draftRef.current.trim()) commit()
  }

  const result: UseTagInputResult = {
    draft,
    setDraft,
    inputProps: {
      value: draft,
      onChange: (e) => setDraft(e.target.value),
      onKeyDown: (event) => {
        if (event.nativeEvent.isComposing) return
        if (event.keyCode === 229) {
          if (event.key === 'Enter') event.preventDefault()
          return
        }
        onKeyDown(event)
      },
      onBlur,
    },
    fieldProps: { value: draft, onValueChange: setDraft, onKeyDown, onBlur },
    add,
    remove: (index) => change(current.current.value.filter((_, j) => j !== index)),
  }
  // Keep the existing enumerable record for callers that copy or serialize the hook result.
  return Object.defineProperty(result, 'fieldProps', { enumerable: false })
}
