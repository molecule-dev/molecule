/**
 * Types of `@molecule/app-footer-angular` — the Angular counterpart of
 * `@molecule/app-footer-react`, same props and DOM.
 *
 * @module
 */

import type { ModalProps } from '@molecule/app-ui'

/** Legal document keys supported by {@link LegalModal} and {@link AppFooter}. */
export type LegalDocumentKey = 'privacyPolicy' | 'termsOfService'

/**
 * The preloader React accepts as `loadContent` — called immediately before the
 * privacy/terms modals open, so an app can lazy-load its legal HTML into the
 * i18n catalog. Only used when `legalMode === 'modal'`.
 */
export type AppFooterLoadContent = (key: LegalDocumentKey) => Promise<void> | void

/** Props for the {@link LegalModal} component. */
export interface LegalModalProps {
  /** Which legal document to display, or `null` when closed. */
  document: LegalDocumentKey | null
  /** Called when the modal is dismissed. In Angular, bind via `(close)`. */
  onClose: () => void
  /** Display name interpolated into the legal document copy (`{{appName}}`). */
  appName: string
  /**
   * Optional site URL (e.g. `https://example.com`) whose `/privacy`,
   * `/privacy-policy`, `/terms`, `/terms-of-service`, and `/terms-and-conditions`
   * links inside the modal switch documents in-place when `documentChange`
   * is bound, instead of opening a new tab. Third-party hosts are never intercepted.
   */
  siteHref?: string
  /**
   * Called when an in-document cross-link (e.g. Privacy Policy link inside Terms
   * of Service) switches to the other legal document in-place. In Angular, bind
   * via `(documentChange)`.
   */
  onDocumentChange?: (document: LegalDocumentKey) => void
  /** Optional lazy preloader called before displaying the modal body. */
  loadContent?: AppFooterLoadContent
  /** Optional modal title overriding the default localized Privacy Policy / Terms of Service title. */
  title?: string
  /** Modal size. Defaults to `'lg'`. */
  size?: ModalProps['size']
  /** Extra classes applied to the underlying `<mol-modal>`. */
  className?: string
  /** Optional custom content projected beneath the legal document body inside the modal. */
  children?: unknown
}

/** Visual presentation variant for `AppFooter`. */
export type AppFooterVariant = 'bar' | 'inline'

/**
 * Props for `AppFooter` — the same props `@molecule/app-footer-react` accepts.
 * There are no node props: every prop is data (the component renders no slots).
 */
export interface AppFooterProps {
  /** Display name interpolated into the "About {{appName}}" link. */
  appName: string
  /**
   * Optional URL or path for the About link. URLs starting with `http`/`https`
   * are rendered as `<a target="_blank">`; other values are rendered as an
   * internal anchor that navigates through the binding's router (React
   * renders a `react-router` `<Link>`). Omit to hide the About link.
   */
  aboutHref?: string
  /**
   * Surface/layout variant:
   * - `'bar'` (default) — full-width footer bar styled with `cm.footerBar`.
   * - `'inline'` — transparent embedded footer that inherits its parent
   *   container's background (ideal inside settings drawers, panels, and cards).
   */
  variant?: AppFooterVariant
  /**
   * How privacy/terms surfaces are presented:
   * - `'modal'` (default) — buttons that open in-place modals with HTML pulled
   *   from the bonded i18n catalog (`content.privacyPolicy` / `content.termsOfService`).
   *   Pass `loadContent` to lazy-load the catalog body before opening.
   * - `'route'` — links to `privacyTo` / `termsTo` (router anchors for in-app
   *   paths, `<a target="_blank">` for `http`/`https` external URLs).
   * - `'none'` — omit Privacy Policy and Terms of Service links and modals.
   */
  legalMode?: 'modal' | 'route' | 'none'
  /**
   * Optional preloader called immediately before the privacy/terms modals
   * open. Only used when `legalMode === 'modal'`. Apps that lazy-load their
   * legal HTML pass `loadContent` from their config; apps that ship the
   * content statically can omit this. In Angular it is an input carrying the
   * function itself.
   */
  loadContent?: AppFooterLoadContent
  /** Path or external `http(s)` URL for Privacy Policy (`legalMode === 'route'`). Default: `/privacy`. */
  privacyTo?: string
  /** Path or external `http(s)` URL for Terms of Service (`legalMode === 'route'`). Default: `/terms`. */
  termsTo?: string
  /**
   * Whether to show the language picker button:
   * - `'auto'` (default) — shown only when more than one locale is registered.
   * - `true` — always show the language picker button.
   * - `false` — never show the language picker button.
   */
  showLanguage?: boolean | 'auto'
  /**
   * Optional version string overriding `useVersion().state().version`.
   * Pass `false` to hide the version label.
   */
  version?: string | false
  /** Extra className on the outer `<footer>` (composed with the variant classes). */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
  /** Optional custom content rendered inside the `<footer>` element. */
  children?: unknown
}
