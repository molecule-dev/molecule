import { Fragment, type JSX, type ReactNode } from 'react'

import { useTranslation } from '@molecule/app-react'
import { getClassMap } from '@molecule/app-ui'
import { Box, TextField } from '@molecule/app-ui-react/elements'

import { TagChip } from './TagChip.js'
import { useTagInput } from './useTagInput.js'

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
  /** Optional per-slot class overrides (`root`, `input`, `chip`). */
  classNames?: TagInputClassNames
  /** Optional custom tag renderer; receives the tag, its index, and a callback to remove it. */
  renderTag?: (tag: string, index: number, remove: () => void) => ReactNode
  /** Additional content rendered inside the tag input container after the text field. */
  children?: ReactNode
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

/**
 * Tokenized tag-input with chip display. Commits the draft on Enter,
 * comma, or Tab AND on blur (clicking away with a non-empty draft adds
 * a tag); Backspace on an empty field removes the last token.
 *
 * Enter never submits an enclosing form: its default action is canceled
 * even when the draft is blank, whitespace-only, rejected, or past
 * `maxTags`. An empty Tab keeps normal browser focus traversal.
 *
 * Controlled component — callers own the `value` array. For markup the
 * app already decided (a design system, a spec's selectors), use
 * {@link useTagInput} directly: this component is that hook plus default markup.
 * @param props - Component props (see {@link TagInputProps}).
 */
export function TagInput({
  value,
  onChange,
  placeholder,
  normalize,
  maxTags,
  className,
  classNames,
  renderTag,
  children,
  id,
  'aria-label': ariaLabel,
  'aria-labelledby': ariaLabelledBy,
  'aria-describedby': ariaDescribedBy,
  'aria-invalid': ariaInvalid,
}: TagInputProps): JSX.Element {
  const cm = getClassMap()
  const { t } = useTranslation()
  const { fieldProps, remove } = useTagInput({ value, onChange, normalize, maxTags })

  return (
    <Box
      as="div"
      className={cm.cn(
        cm.flex({ align: 'center', gap: 'xs', wrap: 'wrap' }),
        cm.sp('p', 2),
        className,
        classNames?.root,
      )}
    >
      {value.map((tag, i) =>
        renderTag ? (
          <Fragment key={`${tag}-${i}`}>{renderTag(tag, i, () => remove(i))}</Fragment>
        ) : (
          <TagChip key={`${tag}-${i}`} onRemove={() => remove(i)} className={classNames?.chip}>
            {tag}
          </TagChip>
        ),
      )}
      <TextField
        as="input"
        type="text"
        id={id}
        aria-label={ariaLabel}
        aria-labelledby={ariaLabelledBy}
        aria-describedby={ariaDescribedBy}
        aria-invalid={ariaInvalid}
        {...fieldProps}
        placeholder={placeholder ?? t('tagInput.placeholder', {}, { defaultValue: 'Add a tag…' })}
        className={cm.cn(cm.flex1, cm.input(), classNames?.input)}
      />
      {children}
    </Box>
  )
}
