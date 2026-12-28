/**
 * Props and results of the Svelte tag-token input — the same props
 * `@molecule/app-tag-input-react` takes (React names), with Svelte's snippets
 * for nodes and its stores for reactive values.
 *
 * @module
 */

import type { Snippet } from 'svelte'
import type { HTMLAttributes } from 'svelte/elements'
import type { Readable } from 'svelte/store'

import type { TextFieldProps } from '@molecule/app-ui'

/** Props for the {@link TagChip} component. */
export interface TagChipProps {
  /** Visible tag text. */
  children: Snippet
  /** Optional remove callback — renders an `×` button when provided. */
  onRemove?: (event?: Event) => void
  /**
   * Optional click callback for the chip body. Fired by mouse click and, for
   * keyboard users, by Enter / Space on the focused chip body. When
   * `onRemove` is also set, the body action moves onto a native button
   * around the label text (a chip holding two controls cannot itself be a
   * button), so mouse users click the same label surface as before.
   */
  onClick?: (event?: Event) => void
  /** Extra classes. */
  className?: string
}

/** Props for the {@link TagList} component. */
export interface TagListProps extends Omit<HTMLAttributes<HTMLUListElement>, 'children' | 'class'> {
  /** Every saved tag, in display order. Empty arrays render an empty list. */
  value: readonly string[]
  /** Additional classes for the list. */
  className?: string
  /** Additional classes for the list (the native Svelte spelling). */
  class?: string
  /** Additional classes for each list item. */
  itemClassName?: string
  /** Optional tag content; the component still renders every value. */
  renderTag?: Snippet<[string, number]>
  /** Additional list items or custom content rendered after the value tags. */
  children?: Snippet | string
}

/** Per-slot class overrides for {@link TagInput}. */
export interface TagInputClassNames {
  /** Extra classes on the outer wrapper (composed with `className`). */
  root?: string
  /** Extra classes on the text input. */
  input?: string
  /** Extra classes on each default {@link TagChip}. */
  chip?: string
}

/** Props for the {@link TagInput} component. */
export interface TagInputProps {
  /** Controlled list of tag values. */
  value: string[]
  /** Called whenever the tag list changes. */
  onChange: (next: string[]) => void
  /** Placeholder shown in the text input when no tokens exist yet. */
  placeholder?: string
  /**
   * Validate/transform an input before adding. Return `null` to reject.
   * Default trims whitespace and rejects empty + duplicate entries.
   */
  normalize?: (raw: string, current: string[]) => string | null
  /** Max tags allowed. When reached, further input is ignored. */
  maxTags?: number
  /** Extra classes on the outer wrapper. */
  className?: string
  /** Per-slot class overrides for root, input, and chips. */
  classNames?: TagInputClassNames
  /** Optional custom tag renderer; receives the tag, its index, and a remove callback. */
  renderTag?: Snippet<[string, number, () => void]>
  /** Additional content rendered inside the tag input container after the text field. */
  children?: Snippet | string
  /** HTML id forwarded to the underlying text input for `<Label htmlFor={id}>` or `<FormField>` association. */
  id?: string
  /** Accessible label forwarded to the underlying text input. */
  'aria-label'?: string
  /** Accessible labelled-by ID reference forwarded to the underlying text input. */
  'aria-labelledby'?: string
  /** Accessible described-by ID reference forwarded to the underlying text input (auto-wired by `<FormField>`). */
  'aria-describedby'?: string
  /** Accessible invalid state forwarded to the underlying text input (auto-wired by `<FormField>`). */
  'aria-invalid'?: boolean | 'true' | 'false'
}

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
  /** Updates the draft from a DOM input event. */
  onChange: (e: Event) => void
  /** Enter/comma/Tab commit the draft; Backspace on an empty draft removes the last tag. */
  onKeyDown: (e: KeyboardEvent) => void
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
  draft: Readable<string>
  /** Replaces the draft text. */
  setDraft: (next: string) => void
  /** Spread onto your own `<input>`: `<input value={$inputProps.value} … />`. */
  inputProps: Readable<TagInputFieldProps>
  /**
   * Spread onto a renderer-neutral `TextField`, which reports its text through
   * `onValueChange`: `<TextField {...$fieldProps} placeholder="…" />`.
   */
  readonly fieldProps: Readable<TagInputTextFieldProps>
  /** Normalizes and adds a tag without clearing the draft; returns whether it was added. */
  add: (raw: string) => boolean
  /** Removes the tag at `index`. */
  remove: (index: number) => void
}
