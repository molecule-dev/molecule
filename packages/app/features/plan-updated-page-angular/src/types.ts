/**
 * Props of `@molecule/app-plan-updated-page-angular` — the angular counterpart
 * of `@molecule/app-plan-updated-page-react`, same props and DOM.
 *
 * @module
 */

/**
 * Props accepted by {@link PlanUpdated} — the same props
 * `@molecule/app-plan-updated-page-react` accepts.
 */
export interface PlanUpdatedProps {
  /** i18n key for the confirmation message. */
  messageKey?: string
  /** Default confirmation message when the key is missing. */
  messageDefault?: string
  /** i18n key for the thank-you line. */
  thankYouKey?: string
  /** Default thank-you line when the key is missing. */
  thankYouDefault?: string
  /** i18n key for the return-home action label. */
  actionKey?: string
  /** Default action label when the key is missing. */
  actionDefault?: string
  /** Href the return-home action navigates to. Defaults to `/`. */
  actionHref?: string
  /**
   * Where the "View receipt" link goes. Defaults to `/billing`; `null` leaves the link out,
   * for an app with no billing page.
   */
  receiptHref?: string | null
  /**
   * Provider name to verify the purchase with when the return URL carries no
   * `provider` parameter (older checkout sessions). Verification is skipped
   * when neither names one.
   */
  provider?: string
  /**
   * Set `false` to render the confirmation without verifying the purchase —
   * only for apps that grant the plan some other way (a provider webhook you
   * know is configured, or a manual back-office flow).
   */
  verify?: boolean
  /** Additional content projected after the page's built-in content. */
  children?: unknown
  /** Additional classes on the page root. */
  className?: string
}
