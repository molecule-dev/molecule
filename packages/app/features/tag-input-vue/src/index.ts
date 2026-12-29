/**
 * Vue tag-token input and tag-chip display.
 *
 * Exports:
 * - `<TagList>` — read-only saved tags on detail/preview screens. Renders every
 *   value in order; optional `itemClassName` and `renderTag` keep app-owned markup.
 * - `<TagChip>` — standalone labeled chip with optional remove button.
 * - `<TagInput>` — controlled tokenizer: Enter, comma, or Tab adds the
 *   draft; blur commits a non-empty draft; Backspace on an empty field
 *   removes the last token. Enter never submits an enclosing form.
 * - `useTagInput()` — the same tag-entry behavior without markup, for an
 *   app whose markup is already decided (a design system, a spec's selectors):
 *   spread `fieldProps` on a renderer-neutral `TextField` or `inputProps` on
 *   your own `<input>`, render the tags yourself, and call `remove(i)` from
 *   your own remove control.
 *
 * This is the Vue counterpart of `@molecule/app-tag-input-react`: the same
 * exports, the same props (React names) and the same DOM for the same input.
 *
 * @example
 * ```ts
 * import { defineComponent, h, ref } from 'vue'
 * import { TagInput } from '@molecule/app-tag-input-vue'
 *
 * export const TagEditor = defineComponent({
 *   setup() {
 *     const tags = ref<string[]>(['vue'])
 *     return () =>
 *       h(TagInput, {
 *         value: tags.value,
 *         onChange: (next: string[]) => {
 *           tags.value = next
 *         },
 *         maxTags: 10,
 *       })
 *   },
 * })
 * ```
 *
 * @example
 * ```ts
 * // TagChip, TagList, and headless useTagInput with custom markup:
 * import { defineComponent, h, type PropType, ref } from 'vue'
 *
 * import { TagChip, TagInput, TagList, useTagInput } from '@molecule/app-tag-input-vue'
 *
 * const TagEditor = defineComponent({
 *   setup() {
 *     const tags = ref<string[]>(['vue'])
 *     return () =>
 *       h('div', [
 *         h(TagInput, {
 *           value: tags.value,
 *           onChange: (next: string[]) => {
 *             tags.value = next
 *           },
 *           maxTags: 10,
 *         }),
 *         h(TagChip, { onRemove: () => (tags.value = tags.value.filter((t) => t !== 'vue')) }, {
 *           default: () => 'vue',
 *         }),
 *       ])
 *   },
 * })
 *
 * // Render the saved record's tags on the destination screen as well as in its editor.
 * const RecordLabels = defineComponent({
 *   props: { labels: { type: Array as PropType<string[]>, required: true } },
 *   setup(props) {
 *     return () => h(TagList, { value: props.labels })
 *   },
 * })
 *
 * // App-owned markup: the input and the tag list are siblings.
 * const ArticleTags = defineComponent({
 *   setup() {
 *     const tags = ref<string[]>([])
 *     const { inputProps, remove } = useTagInput(() => ({
 *       value: tags.value,
 *       onChange: (next: string[]) => {
 *         tags.value = next
 *       },
 *     }))
 *     return () =>
 *       h('div', [
 *         h('input', { ...inputProps.value }),
 *         h(
 *           'ul',
 *           tags.value.map((tag, i) =>
 *             h('li', { key: tag }, [
 *               h('button', { type: 'button', onClick: () => remove(i) }, 'Remove'),
 *               ` ${tag}`,
 *             ]),
 *           ),
 *         ),
 *       ])
 *   },
 * })
 * ```
 *
 * @remarks
 * - `<TagInput>` and `<TagChip>` need the app's i18n provider and a ClassMap
 *   bond wired (`useTranslation()` / `getClassMap()` throw otherwise).
 *   `useTagInput` itself needs neither; the app owns its markup and text.
 * - A chip's visible text is its default slot. Node-valued props may also be
 *   passed as a same-named slot.
 * - `add(raw)` adds an independent value without changing the draft (for
 *   example, a suggestion). A custom draft-commit control should call
 *   `add(draft)` followed by `setDraft('')` to avoid a later blur reusing it.
 *   Actions compose within one tick and reconcile to the controlled `value`.
 * - Committing happens on Enter/comma/Tab AND on blur — clicking away
 *   with a non-empty draft adds a tag; keep that in mind in forms.
 * - Enter inside the field is always swallowed: a blank, rejected, or
 *   over-`maxTags` draft does nothing and never submits an enclosing
 *   form. An empty Tab keeps normal browser focus traversal.
 * - Default `normalize` trims whitespace and rejects empties +
 *   duplicates; pass your own to lowercase, validate, or map values
 *   (return `null` to reject).
 * - When `maxTags` is reached further input is silently discarded (the
 *   draft clears, no error UI).
 * - `<TagChip>` ships no background surface of its own — add one via
 *   `className` if bare text chips are too subtle in your theme.
 *
 * @module
 */

export * from './TagChip.js'
export * from './TagInput.js'
export * from './TagList.js'
export * from './types.js'
export * from './useTagInput.js'
