import { type JSX, type ReactNode, useState } from 'react'

import { OAuthButtons as OAuthButtonRow, OAuthDivider } from '@molecule/app-oauth-buttons-react'
import { useOAuth, type UseOAuthConfig } from '@molecule/app-react'
import { getClassMap } from '@molecule/app-ui'
import { Box } from '@molecule/app-ui-react/elements'

/** Props for {@link OAuthButtons}. */
export interface OAuthButtonsProps {
  /** The app's OAuth config (`oauthConfig` in its `config.ts`), passed to `useOAuth()`. */
  oauthConfig: UseOAuthConfig
  /** Extra class applied to the outer wrapper. */
  className?: string
  /** Icon size in pixels. Defaults to 30. */
  iconSize?: number
  /** Logo color mode — `'brand'` (default, official multi-color) or `'mono'`. */
  iconMode?: 'brand' | 'mono'
  /** When true, render the provider label text next to the logo. */
  showLabels?: boolean
  /** Override the default "or continue with" divider text. */
  dividerKey?: string
  dividerDefault?: string
  /**
   * Called after a successful OAuth login (the session is already
   * established) — e.g. `() => navigate('/dashboard')`.
   */
  onSuccess?: () => void
  /**
   * Called when the OAuth callback exchange fails. The (already visible)
   * inline error message is passed through for hosts that also want to
   * surface it elsewhere.
   */
  onError?: (error: string) => void
  /**
   * Content rendered under the provider buttons (a terms note, an SSO link, …).
   */
  children?: ReactNode
}

/**
 * Config-driven OAuth provider button row rendered beneath a
 * login/signup form.
 *
 * This is the convenience layer over the primitives in
 * `@molecule/app-oauth-buttons-react`: it reads `providers` + `redirect`
 * from `useOAuth(oauthConfig)`, then composes `<OAuthDivider>` (the "or
 * continue with" rule) above `<OAuthButtons>` (the button row). Apps
 * with an `oauthConfig` object use this; apps that already hold a raw
 * provider list use the lower-level `<OAuthButtons>` directly.
 *
 * The component also owns the CALLBACK half of the page-based flow:
 * `useOAuth` detects `?code&state` on the page this row is mounted on,
 * exchanges the code, and reports the outcome here — a failed exchange
 * (forged/expired code, state mismatch, provider rejection) renders a
 * VISIBLE inline error (`data-mol-id="oauth-error"`, `role="alert"`)
 * instead of failing silently, and a success fires `onSuccess` so the
 * host can navigate into the app.
 *
 * @param props - Component props (see {@link OAuthButtonsProps}).
 */
export function OAuthButtons({
  oauthConfig,
  className,
  iconSize = 30,
  iconMode = 'brand',
  showLabels = false,
  dividerKey = 'oauth.orContinueWith',
  dividerDefault = 'or continue with',
  onSuccess,
  onError,
  children,
}: OAuthButtonsProps): JSX.Element | null {
  const cm = getClassMap()
  const [error, setError] = useState<string | null>(null)
  const { providers, redirect } = useOAuth({
    ...oauthConfig,
    onSuccess: () => {
      setError(null)
      onSuccess?.()
    },
    onError: (message: string) => {
      // The message is the api's (localized) error body or the hook's
      // fallback — render it so a failed callback is never invisible.
      setError(message)
      onError?.(message)
    },
  })

  if (!providers.length) return null

  return (
    // One column with no gap of its own: the divider's own margin is the gap between it and
    // the error or the button row, the same distance in a browser and in a native column.
    <Box as="div" className={cm.cn(cm.stack(0), className)}>
      <OAuthDivider labelKey={dividerKey} labelDefault={dividerDefault} />
      {error && (
        // No margin here: in the column the divider's margin below already set the gap, and a
        // margin of its own would double it.
        <Box as="div" className={cm.textError} role="alert" data-mol-id="oauth-error">
          {error}
        </Box>
      )}
      <OAuthButtonRow
        providers={providers}
        onSelect={redirect}
        iconSize={iconSize}
        iconMode={iconMode}
        showLabels={showLabels}
      />
      {children}
    </Box>
  )
}
