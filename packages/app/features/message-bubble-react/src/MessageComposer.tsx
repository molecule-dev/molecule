import type { JSX, ReactNode } from 'react'
import { useState } from 'react'

import { useTranslation } from '@molecule/app-react'
import { getClassMap } from '@molecule/app-ui'
import { Button, Textarea } from '@molecule/app-ui-react'
import { Box } from '@molecule/app-ui-react/elements'

/** Props for {@link MessageComposer}. */
export interface MessageComposerProps {
  /** Optional extra controls rendered at the end of the composer bar. */
  children?: ReactNode
  /** Called when the user submits. */
  onSubmit: (value: string) => void
  /** Optional placeholder. */
  placeholder?: string
  /** Whether Ctrl/Cmd-Enter submits. Defaults to true. */
  submitOnEnter?: boolean
  /** Optional leading slot (e.g. attachment button). */
  leading?: ReactNode
  /** Optional trailing slot rendered before the submit button. */
  trailing?: ReactNode
  /** Disable input + submit. */
  disabled?: boolean
  /** Extra classes. */
  className?: string
}

/**
 * Message input row — text area + optional leading/trailing slots + submit button.
 * @param props - Component props (see {@link MessageComposerProps}).
 */
export function MessageComposer({
  children,
  onSubmit,
  placeholder,
  submitOnEnter = true,
  leading,
  trailing,
  disabled,
  className,
}: MessageComposerProps): JSX.Element {
  const cm = getClassMap()
  const { t } = useTranslation()
  const [value, setValue] = useState('')

  /** Trims the current value and calls onSubmit, then resets the textarea. */
  function submit(): void {
    const v = value.trim()
    if (!v) return
    onSubmit(v)
    setValue('')
  }

  return (
    <Box as="div" className={cm.cn(cm.flex({ align: 'end', gap: 'sm' }), cm.sp('p', 2), className)}>
      {leading}
      <Textarea
        value={value}
        onChange={(e) => setValue((e.target as HTMLTextAreaElement).value)}
        placeholder={
          placeholder ?? t('composer.placeholder', {}, { defaultValue: 'Write a message…' })
        }
        disabled={disabled}
        onKeyDown={(e) => {
          if (submitOnEnter && e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
            e.preventDefault()
            submit()
          }
        }}
        className={cm.flex1}
      />
      {trailing}
      <Button onClick={submit} disabled={disabled || !value.trim()}>
        {t('composer.send', {}, { defaultValue: 'Send' })}
      </Button>
      {children}
    </Box>
  )
}
