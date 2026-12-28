/**
 * React tag-token input, chip display, and headless `useTagInput` hook.
 *
 * Exports:
 * - `<TagInput>`: controlled tokenizer with chip display.
 * - `useTagInput()`: headless tag-entry hook returning `{ draft, setDraft, inputProps, fieldProps, add, remove }` for app-owned markup, disabled states, or suggestion pickers.
 * - `<TagChip>`: standalone labeled chip with optional `onRemove` and keyboard-accessible `onClick`.
 * - `<TagList>`: read-only `<ul>` of saved tags on detail/preview screens (accepts `value`, `className`, `itemClassName`, `renderTag`, `children`, plus forwarded `BoxProps` such as `id`, `aria-label`, and `data-mol-id`).
 *
 * `TagInputProps` (exact props):
 * - `value: string[]` (required): controlled tag array.
 * - `onChange: (next: string[]) => void` (required): called when tags are added or removed.
 * - `placeholder?: string`: input placeholder (defaults to `t('tagInput.placeholder', {}, { defaultValue: 'Add a tag...' })`).
 * - `normalize?: (raw: string, current: string[]) => string | null`: validates/transforms input; return `null` to reject (default trims whitespace and rejects empty strings and duplicates).
 * - `maxTags?: number`: maximum tags allowed; once reached, further committed drafts are cleared and ignored (no error UI).
 * - `className?: string`: extra classes on the outer wrapper `<div>`.
 * - `classNames?: { root?: string; input?: string; chip?: string }`: per-slot class overrides.
 * - `renderTag?: (tag: string, index: number, remove: () => void) => ReactNode`: custom tag renderer replacing default `<TagChip>`.
 * - `children?: ReactNode`: extra content rendered inside the wrapper after the text input (for example, a tag count or suggestion buttons).
 * - `id?: string`, `'aria-label'?: string`, `'aria-labelledby'?: string`, `'aria-describedby'?: string`, `'aria-invalid'?: boolean | 'true' | 'false'`: forwarded to the underlying text input. Wrapping `<TagInput>` in `<FormField label={...} error={...}>` automatically wires `id`, `aria-describedby`, and `aria-invalid`; standalone usage takes `aria-label` or `id` paired with `<Label htmlFor={id}>`.
 *
 * No `suggestions` or `disabled` prop on `TagInput`: to add suggestions or a
 * `disabled` input (or other native `<input>` props), use `useTagInput({ value, onChange, normalize, maxTags })`
 * with your own `<input {...inputProps} disabled={...} />` and call `add(suggestion)`
 * on click (or render suggestion controls inside `TagInput`'s `children` slot).
 *
 * Keyboard and blur interactions (`TagInput` and `useTagInput`):
 * - `Enter`: always calls `preventDefault()` (never submits an enclosing `<form>`, even when blank, rejected, or at `maxTags`), commits a non-empty draft, and clears it. Skipped during IME composition or with `Ctrl`/`Meta`/`Alt`.
 * - `,` (comma) and `Tab` (unmodified, no `Shift`): commit and clear a non-empty draft; an empty `Tab` or `Shift+Tab` keeps normal focus traversal.
 * - `Backspace`: removes the last tag when the draft is empty (`draft === ''`) and tags exist.
 * - Blur (`onBlur`): commits and clears a non-empty draft when focus leaves the input.
 *
 * @example
 * ```tsx
 * import { useState } from 'react'
 *
 * import { TagInput, TagList } from '@molecule/app-tag-input-react'
 *
 * function TagEditor() {
 *   const [tags, setTags] = useState<string[]>(['react'])
 *   return (
 *     <>
 *       <TagInput
 *         value={tags}
 *         onChange={setTags}
 *         maxTags={10}
 *         placeholder="Add a tag"
 *         aria-label="Tags"
 *       />
 *       <TagList value={tags} />
 *     </>
 *   )
 * }
 * ```
 *
 * @example
 * ```tsx
 * // App-owned markup with suggestions, disabled input, TagChip, and useTagInput:
 * import { useTranslation } from '@molecule/app-react'
 * import { TagChip, useTagInput } from '@molecule/app-tag-input-react'
 *
 * function ArticleTags({
 *   tags,
 *   setTags,
 *   suggestions,
 *   disabled,
 * }: {
 *   tags: string[]
 *   setTags: (t: string[]) => void
 *   suggestions: string[]
 *   disabled?: boolean
 * }) {
 *   const { t } = useTranslation()
 *   const { inputProps, add, remove } = useTagInput({ value: tags, onChange: setTags })
 *   return (
 *     <>
 *       <input {...inputProps} disabled={disabled} />
 *       <div>
 *         {suggestions.map((item) => (
 *           <button key={item} type="button" disabled={disabled} onClick={() => add(item)}>
 *             {item}
 *           </button>
 *         ))}
 *       </div>
 *       <ul>
 *         {tags.map((tag, i) => (
 *           <li key={tag}>
 *             <TagChip onRemove={() => remove(i)}>{tag}</TagChip>
 *             <button type="button" onClick={() => remove(i)}>
 *               {t('tagChip.remove', {}, { defaultValue: 'Remove' })}
 *             </button>
 *           </li>
 *         ))}
 *       </ul>
 *     </>
 *   )
 * }
 * ```
 *
 * @remarks
 * - **Provider requirements:** `<TagInput>`, `<TagChip>`, and `<TagList>` require
 *   a bonded ClassMap (`getClassMap()`). `<TagInput>` and `<TagChip>` (and
 *   `<TagList>` when using default `TagChip` without `renderTag`) also require
 *   `I18nProvider` (`useTranslation()`). `useTagInput()` needs neither.
 * - **`useTagInput` actions:** `add(raw)` normalizes and appends without altering
 *   `draft` (ideal for clicking a suggestion) and returns `true` when added. A
 *   custom draft-commit button should call `add(draft)` followed by `setDraft('')`
 *   so a later blur does not re-commit the draft. Multiple `add`/`remove` calls
 *   compose within one React batch and reconcile to the controlled `value` on the
 *   next commit. Spread `fieldProps` on `<TextField as="input">` or `inputProps`
 *   on `<input>`.
 * - **Blur commits:** clicking away with a non-empty draft adds a tag; keep this
 *   in mind when placing the input inside a form.
 * - **Enter handling:** Enter is always canceled so an enclosing form is never
 *   submitted implicitly, including on blank, rejected, or over-`maxTags` drafts.
 * - **Default `normalize`:** trims whitespace and rejects empty strings and
 *   duplicates; pass a custom `normalize` to lowercase, validate, or transform
 *   values (returning `null` rejects).
 * - **`TagChip` styling:** `<TagChip>` ships no background surface of its own;
 *   add one via `className` (or `classNames.chip` on `TagInput`) if needed.
 *
 * @module
 */

export * from './TagChip.js'
export * from './TagInput.js'
export * from './TagList.js'
export * from './useTagInput.js'
