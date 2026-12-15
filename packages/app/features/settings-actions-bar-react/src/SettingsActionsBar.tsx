import type { JSX, ReactNode } from 'react'

import { useTranslation } from '@molecule/app-react'
import { slot } from '@molecule/app-react/render'
import { getClassMap } from '@molecule/app-ui'
import { Button } from '@molecule/app-ui-react'
import { Box, Text } from '@molecule/app-ui-react/elements'

/** Props accepted by the {@link SettingsActionsBar} component. */
export interface SettingsActionsBarProps {
  /** Called when Save is clicked. */
  onSave: () => void | Promise<void>
  /** Called when Cancel is clicked. Hides Cancel if omitted. */
  onCancel?: () => void
  /** When true, the Save button disables and shows a loading label. */
  loading?: boolean
  /** When true, the Save button is disabled without a loading label. */
  disabled?: boolean
  /** When set, shows a "Saved" badge with the relative time. Epoch ms. */
  savedAt?: number | null
  /** Error text rendered inline. */
  error?: ReactNode
  /** Sticky-to-bottom. Defaults to true. */
  sticky?: boolean
  /** Additional content rendered before the buttons (status indicator, last-edited info). */
  leading?: ReactNode
  /** Additional action elements or custom content rendered alongside the action buttons. */
  children?: ReactNode
  /** Custom label for the Save button (overrides the translated default `'Save changes'`). */
  saveLabel?: string
  /** Custom label for the Save button while `loading` is true (overrides `'Saving…'`). */
  savingLabel?: string
  /** Custom label for the Cancel button (overrides the translated default `'Cancel'`). */
  cancelLabel?: string
  /**
   * Layout variant: `'sticky'` (default) renders a full-width sticky surface bar
   * with top border and padding; `'inline'` omits the surface, border, padding,
   * and sticky positioning so the bar fits inside cards or modals.
   */
  variant?: 'sticky' | 'inline'
  /** Extra classes. */
  className?: string
}

/**
 * Formats an epoch-ms timestamp as a short human-readable relative string (e.g. "3m ago").
 * @param epochMs
 */
function formatRelativeShort(epochMs: number): string {
  if (!Number.isFinite(epochMs)) return ''
  const s = Math.floor((Date.now() - epochMs) / 1000)
  if (s < 5) return 'just now'
  if (s < 60) return `${s}s ago`
  if (s < 3600) return `${Math.floor(s / 60)}m ago`
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`
  return `${Math.floor(s / 86400)}d ago`
}

/**
 * Sticky bottom / inline Save-Cancel bar for settings and forms.
 *
 * Features:
 * - Primary Save button with loading/disabled state.
 * - Optional Cancel button.
 * - "Saved Xm ago" status when `savedAt` is provided.
 * - Inline error text.
 * - Optional leading slot for custom status badges.
 * @param props - Component props (see {@link SettingsActionsBarProps}).
 */
export function SettingsActionsBar({
  onSave,
  onCancel,
  loading,
  disabled,
  savedAt,
  error: errorProp,
  sticky = true,
  leading,
  children,
  saveLabel,
  savingLabel,
  cancelLabel,
  variant = 'sticky',
  className,
}: SettingsActionsBarProps): JSX.Element {
  const error = slot(errorProp)
  const cm = getClassMap()
  const { t } = useTranslation()
  const isInline = variant === 'inline'
  return (
    <Box
      as="div"
      className={
        isInline
          ? cm.cn(
              cm.flex({ align: 'center', justify: 'between', gap: 'md', wrap: 'wrap' }),
              className,
            )
          : cm.cn(
              // A real theme surface + top border so the (sticky) bar is opaque and
              // page content no longer shows through it while scrolling. Both are
              // theme tokens, never hardcoded colors, so light/dark stay correct.
              cm.surface,
              cm.borderT,
              cm.flex({ align: 'center', justify: 'between', gap: 'md', wrap: 'wrap' }),
              cm.sp('px', 4),
              cm.sp('py', 3),
              className,
            )
      }
      webStyle={!isInline && sticky ? { position: 'sticky', bottom: 0, zIndex: 5 } : undefined}
    >
      <Box as="div" className={cm.flex({ align: 'center', gap: 'sm' })}>
        {leading}
        {savedAt !== null && savedAt !== undefined && Number.isFinite(savedAt) && (
          <Text as="span" className={cm.cn(cm.textSize('xs'), cm.fontWeight('semibold'))}>
            {t(
              'settingsActions.saved',
              { at: formatRelativeShort(savedAt) },
              { defaultValue: 'Saved {{at}}' },
            )}
          </Text>
        )}
        {error && (
          <Box as="span" className={cm.textSize('sm')}>
            {error}
          </Box>
        )}
      </Box>
      <Box as="div" className={cm.flex({ align: 'center', gap: 'sm' })}>
        {children}
        {onCancel && (
          <Button variant="ghost" onClick={onCancel} disabled={loading}>
            {cancelLabel ?? t('settingsActions.cancel', {}, { defaultValue: 'Cancel' })}
          </Button>
        )}
        <Button
          variant="solid"
          color="primary"
          onClick={() => void onSave()}
          disabled={loading || disabled}
        >
          {loading
            ? (savingLabel ?? t('settingsActions.saving', {}, { defaultValue: 'Saving…' }))
            : (saveLabel ?? t('settingsActions.save', {}, { defaultValue: 'Save changes' }))}
        </Button>
      </Box>
    </Box>
  )
}
