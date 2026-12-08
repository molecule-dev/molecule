import type { UIClassMap } from '@molecule/app-ui'

/** The variants of a notification pill and of a notification dot. */
export type NotificationVariant = 'error' | 'warning' | 'info' | 'success' | 'neutral'

/**
 * The background of a notification pill or dot for a variant, as the ClassMap gives it: a tone's
 * solid colour or, for `neutral`, the secondary surface, a visible neutral fill in light and dark.
 *
 * @param cm - The ClassMap.
 * @param variant - The variant.
 * @returns The background classes.
 */
export const variantBackground = (cm: UIClassMap, variant: NotificationVariant): string =>
  variant === 'neutral' ? cm.surfaceSecondary : cm.bgTone(variant)
