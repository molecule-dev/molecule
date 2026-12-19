/**
 * Types for the Vue app-shell footer.
 *
 * @module
 */

import type { VNodeChild } from 'vue'

import type { ModalProps } from '@molecule/app-ui'

/** Legal document keys supported by {@link LegalModal} and {@link AppFooter}. */
export type LegalDocumentKey = 'privacyPolicy' | 'termsOfService'

/**
 * The preloader `loadContent` takes: called immediately before the
 * privacy/terms modals open, so an app can lazy-load its legal HTML into the
 * i18n catalog. Only used when `legalMode === 'modal'`.
 */
export type AppFooterLoadContent = (key: LegalDocumentKey) => Promise<void> | void

/** Props for the {@link LegalModal} component. */
export interface LegalModalProps {
  /** Which legal document to display, or `null` when closed. */
  document: LegalDocumentKey | null
  /** Called when the modal is dismissed. */
  onClose: () => void
  /** Display name interpolated into the legal document copy (`{{appName}}`). */
  appName: string
  /**
   * Optional site URL (e.g. `https://example.com`) whose `/privacy`,
   * `/privacy-policy`, `/terms`, `/terms-of-service`, and `/terms-and-conditions`
   * links inside the modal switch documents in-place when {@link onDocumentChange}
   * is provided, instead of opening a new tab. Third-party hosts are never intercepted.
   */
  siteHref?: string
  /**
   * Called when an in-document cross-link (e.g. Privacy Policy link inside Terms
   * of Service) switches to the other legal document in-place.
   */
  onDocumentChange?: (document: LegalDocumentKey) => void
  /** Optional lazy preloader called before displaying the modal body. */
  loadContent?: AppFooterLoadContent
  /** Optional modal title overriding the default localized Privacy Policy / Terms of Service title. */
  title?: string
  /** Modal size. Defaults to `'lg'`. */
  size?: ModalProps['size']
  /** Extra classes applied to the underlying `<Modal>`. */
  className?: string
  /** Optional custom content rendered beneath the legal document body inside the modal. */
  children?: VNodeChild
}

/** Visual presentation variant for {@link AppFooter}. */
export type AppFooterVariant = 'bar' | 'inline'

/** Props for the {@link AppFooter} component. */
export interface AppFooterProps {
  /** Display name interpolated into the "About {{appName}}" link. */
  appName: string
  /**
   * Optional URL or path for the About link. URLs starting with `http`/`https`
   * are rendered as `<a target="_blank">`; other values are rendered as a
   * router link that navigates in-app. Omit to hide the About link.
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
   * - `'route'` — links to `privacyTo` / `termsTo` (router `<Link>` for in-app
   *   paths, `<a target="_blank">` for `http`/`https` external URLs).
   * - `'none'` — omit Privacy Policy and Terms of Service links and modals.
   */
  legalMode?: 'modal' | 'route' | 'none'
  /**
   * Optional preloader called immediately before the privacy/terms modals
   * open. Only used when `legalMode === 'modal'`. Apps that lazy-load their
   * legal HTML pass `loadContent` from their config; apps that ship the
   * content statically can omit this.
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
   * Optional version string overriding `useVersion().state.version`.
   * Pass `false` to hide the version label.
   */
  version?: string | false
  /** Extra className on the outer `<footer>` (composed with the variant classes). */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
  /** Optional custom content rendered inside the `<footer>` element. */
  children?: VNodeChild
}
