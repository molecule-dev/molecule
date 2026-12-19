import { type ReactNode, useEffect, useState } from 'react'

import { useRichTranslation, useTranslation, useVersion } from '@molecule/app-react'
import { getClassMap, type ModalProps } from '@molecule/app-ui'
import { Icon, Modal } from '@molecule/app-ui-react'
import { Anchor, Box, Link, Pressable, RichText, Text } from '@molecule/app-ui-react/elements'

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
  children?: ReactNode
}

/**
 * Extracts a normalized host name (without leading `www.`) from an `http(s)` URL.
 *
 * @param href - Candidate URL string.
 * @returns Lowercased hostname or `null` when invalid or non-HTTP(S).
 */
function normalizeHost(href: string): string | null {
  try {
    const url = new URL(href)
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null
    return url.hostname.replace(/^www\./i, '').toLowerCase()
  } catch (_error) {
    /* Non-URL strings (e.g. relative paths or malformed hrefs) return null. */
    return null
  }
}

/**
 * Maps an anchor `href` inside a legal document to the corresponding modal
 * document key when it targets a relative/hash path or the same site host.
 *
 * @param href - Anchor `href` attribute value.
 * @param siteHref - Optional app website URL used to recognize same-site links.
 * @returns Matching legal document key, or `null` for external/non-legal links.
 */
function resolveLegalDocumentLink(href: string, siteHref?: string): LegalDocumentKey | null {
  const trimmed = href.trim()
  if (!trimmed) return null
  let targetPath: string
  if (trimmed.startsWith('#')) {
    targetPath = trimmed.slice(1)
  } else if (trimmed.startsWith('/')) {
    targetPath = trimmed.split(/[?#]/)[0] ?? ''
  } else {
    const linkHost = normalizeHost(trimmed)
    const allowedHost = siteHref ? normalizeHost(siteHref) : null
    if (!linkHost || !allowedHost || linkHost !== allowedHost) return null
    try {
      targetPath = new URL(trimmed).pathname
    } catch (_error) {
      /* Unparseable href falls through to normal browser link navigation. */
      return null
    }
  }
  const normalized = targetPath.replace(/^\/+|\/+$/g, '').toLowerCase()
  if (normalized === 'privacy' || normalized === 'privacy-policy') return 'privacyPolicy'
  if (
    normalized === 'terms' ||
    normalized === 'terms-of-service' ||
    normalized === 'terms-and-conditions'
  ) {
    return 'termsOfService'
  }
  return null
}

/**
 * Reusable in-place legal document modal for Privacy Policy and Terms of Service.
 *
 * Lazily invokes `loadContent` (when supplied) before opening, then renders
 * `content.privacyPolicy` or `content.termsOfService` from the bonded i18n
 * catalog via `<RichText>` with an honest `footer.legalNotConfigured` fallback.
 * When `onDocumentChange` is provided, in-document links pointing to the app's
 * own Privacy Policy or Terms of Service switch documents in-place instead of
 * opening a new tab.
 *
 * @param props - Component props (see {@link LegalModalProps}).
 */
export function LegalModal({
  document,
  onClose,
  appName,
  siteHref,
  onDocumentChange,
  loadContent,
  title,
  size = 'lg',
  className,
  children,
}: LegalModalProps): React.JSX.Element {
  const cm = getClassMap()
  const { t } = useTranslation()
  const tRich = useRichTranslation()
  const [loadedDoc, setLoadedDoc] = useState<LegalDocumentKey | null>(null)

  useEffect(() => {
    if (!document) {
      setLoadedDoc(null)
      return
    }
    if (!loadContent) return
    let cancelled = false
    Promise.resolve(loadContent(document)).finally(() => {
      if (!cancelled) setLoadedDoc(document)
    })
    return () => {
      cancelled = true
    }
  }, [document, loadContent])

  // Keep the previously loaded document displayed while switching so the modal
  // transitions smoothly in-place without flashing closed.
  const displayedDoc = document === null ? null : loadContent ? loadedDoc : document
  const isOpen = displayedDoc !== null
  const resolvedTitle =
    title ??
    (displayedDoc === 'termsOfService'
      ? t('footer.termsOfService', {}, { defaultValue: 'Terms of Service' })
      : t('footer.privacyPolicy', {}, { defaultValue: 'Privacy Policy' }))

  const legalNotConfigured = t(
    'footer.legalNotConfigured',
    {},
    {
      defaultValue: 'This content has not been configured yet. The app owner must provide it.',
    },
  )

  const contentKey =
    displayedDoc === 'termsOfService' ? 'content.termsOfService' : 'content.privacyPolicy'
  const nodes = isOpen ? tRich(contentKey, { appName }, { defaultValue: '' }) : []
  // A whitespace entity such as &nbsp; still counts as configured catalog content.
  const hasContent =
    nodes.some((node) => node.kind !== 'text' || node.text.trim()) ||
    (nodes.length > 0 && t(contentKey, { appName }, { defaultValue: '' }).trim())

  const [dialogEl, setDialogEl] = useState<HTMLDivElement | null>(null)

  useEffect(() => {
    if (
      !isOpen ||
      !onDocumentChange ||
      !dialogEl ||
      typeof dialogEl.addEventListener !== 'function'
    )
      return
    const handleBodyClick = (rawEvent: Event): void => {
      const event = rawEvent as MouseEvent
      if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) {
        return
      }
      const target = event.target as { closest?: (selector: string) => unknown } | null
      const anchor = target?.closest?.('a[href]') as {
        getAttribute?: (name: string) => string | null
      } | null
      const href = anchor?.getAttribute?.('href')
      if (!href) return
      const nextDoc = resolveLegalDocumentLink(href, siteHref)
      if (!nextDoc) return
      event.preventDefault()
      dialogEl.scrollTop = 0
      for (const el of dialogEl.querySelectorAll('*')) {
        if (el.scrollTop > 0) el.scrollTop = 0
      }
      onDocumentChange(nextDoc)
    }
    dialogEl.addEventListener('click', handleBodyClick)
    return () => dialogEl.removeEventListener('click', handleBodyClick)
  }, [dialogEl, isOpen, onDocumentChange, siteHref])

  return (
    <Modal
      ref={setDialogEl}
      open={isOpen}
      onClose={onClose}
      title={resolvedTitle}
      size={size}
      className={className}
    >
      {hasContent ? (
        <RichText className={cm.prose} nodes={nodes} />
      ) : (
        <Text as="p" className={cm.prose}>
          {legalNotConfigured}
        </Text>
      )}
      {children}
    </Modal>
  )
}

/** Visual presentation variant for {@link AppFooter}. */
export type AppFooterVariant = 'bar' | 'inline'

/** Props for the AppFooter component. */
export interface AppFooterProps {
  /** Display name interpolated into the "About {{appName}}" link. */
  appName: string
  /**
   * Optional URL or path for the About link. URLs starting with `http`/`https`
   * are rendered as `<a target="_blank">`; other values are rendered as a
   * `<Link>` from `@molecule/app-react/link`. Omit to hide the About link.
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
  children?: ReactNode
}

const isExternalHref = (href: string): boolean => /^https?:\/\//i.test(href)

/**
 * App-shell footer — About link, Privacy/Terms modals, language picker, version.
 *
 * Reproduces the Footer pattern that appears in 9 flagship apps with one line
 * of variation (external WEBSITE_URL vs internal /about). Privacy/Terms HTML
 * is loaded lazily through the `loadContent` callback when supplied, then
 * rendered from the bonded i18n catalog (`content.privacyPolicy`,
 * `content.termsOfService`). Those keys are EMPTY by default (the app supplies
 * its real legal HTML); until it does, the modal shows a clear
 * `footer.legalNotConfigured` placeholder rather than a silently-blank modal.
 */
export function AppFooter({
  appName,
  aboutHref,
  variant = 'bar',
  legalMode = 'modal',
  loadContent,
  privacyTo = '/privacy',
  termsTo = '/terms',
  showLanguage = 'auto',
  version: versionProp,
  className,
  dataMolId,
  children,
}: AppFooterProps): React.JSX.Element {
  const cm = getClassMap()
  const { t, locale, setLocale, locales } = useTranslation()
  const { state: versionState } = useVersion()
  const [legalDoc, setLegalDoc] = useState<LegalDocumentKey | null>(null)
  const [languageOpen, setLanguageOpen] = useState(false)

  const resolvedVersion =
    versionProp === false
      ? null
      : t(
          'footer.version',
          { version: versionProp ?? (versionState.version || '1.0.0') },
          { defaultValue: 'v{{version}}' },
        )

  const languageVisible = showLanguage === true || (showLanguage === 'auto' && locales.length > 1)
  const footerClasses =
    variant === 'inline'
      ? cm.cn(
          cm.w('full'),
          cm.flex({ wrap: 'wrap', align: 'center', justify: 'around', gap: 'xs' }),
          cm.sp('p', 1),
          cm.textSize('xs'),
          cm.textMuted,
          className,
        )
      : cm.cn(cm.footerBar, className)

  const aboutLabel = t('footer.about', { appName }, { defaultValue: 'About {{appName}}' })

  const openPrivacy = (): void => {
    setLegalDoc('privacyPolicy')
  }

  const openTerms = (): void => {
    setLegalDoc('termsOfService')
  }

  return (
    <>
      {/* `<footer>` (contentinfo landmark), not a bare <section> — axe's
          `region` rule requires all page content inside landmarks, and
          screen-reader users jump to the footer by landmark. */}
      <Box as="footer" className={footerClasses} data-mol-id={dataMolId}>
        {aboutHref ? (
          isExternalHref(aboutHref) ? (
            <Anchor
              href={aboutHref}
              target="_blank"
              rel="noopener noreferrer"
              className={cm.footerLink}
            >
              {aboutLabel}
            </Anchor>
          ) : (
            <Link className={cm.footerLink} to={aboutHref}>
              {aboutLabel}
            </Link>
          )
        ) : null}
        {legalMode === 'modal' ? (
          <>
            <Pressable as="button" type="button" onClick={openPrivacy} className={cm.footerButton}>
              {t('footer.privacyPolicy', {}, { defaultValue: 'Privacy Policy' })}
            </Pressable>
            <Pressable as="button" type="button" onClick={openTerms} className={cm.footerButton}>
              {t('footer.termsOfService', {}, { defaultValue: 'Terms of Service' })}
            </Pressable>
          </>
        ) : legalMode === 'route' ? (
          <>
            {isExternalHref(privacyTo) ? (
              <Anchor
                href={privacyTo}
                target="_blank"
                rel="noopener noreferrer"
                className={cm.footerButton}
              >
                {t('footer.privacyPolicy', {}, { defaultValue: 'Privacy Policy' })}
              </Anchor>
            ) : (
              <Link className={cm.footerButton} to={privacyTo}>
                {t('footer.privacyPolicy', {}, { defaultValue: 'Privacy Policy' })}
              </Link>
            )}
            {isExternalHref(termsTo) ? (
              <Anchor
                href={termsTo}
                target="_blank"
                rel="noopener noreferrer"
                className={cm.footerButton}
              >
                {t('footer.termsOfService', {}, { defaultValue: 'Terms of Service' })}
              </Anchor>
            ) : (
              <Link className={cm.footerButton} to={termsTo}>
                {t('footer.termsOfService', {}, { defaultValue: 'Terms of Service' })}
              </Link>
            )}
          </>
        ) : null}
        {languageVisible ? (
          <Pressable
            as="button"
            type="button"
            onClick={() => setLanguageOpen(true)}
            className={cm.footerButton}
            aria-label={t('footer.language', {}, { defaultValue: 'Language' })}
          >
            <Icon name="globe" size={14} /> {locales.find((l) => l.code === locale)?.name}
          </Pressable>
        ) : null}
        {resolvedVersion !== null ? (
          <Text as="span" className={cm.footerLink}>
            {resolvedVersion}
          </Text>
        ) : null}
        {children}
      </Box>
      {legalMode === 'modal' && (
        <LegalModal
          document={legalDoc}
          onDocumentChange={setLegalDoc}
          onClose={() => setLegalDoc(null)}
          appName={appName}
          siteHref={aboutHref}
          loadContent={loadContent}
        />
      )}
      {languageVisible && (
        <Modal
          open={languageOpen}
          onClose={() => setLanguageOpen(false)}
          title={t('footer.language', {}, { defaultValue: 'Language' })}
          size="lg"
        >
          <Box as="div" className={cm.languageGrid}>
            {[...locales]
              .sort((a, b) => a.name.localeCompare(b.name))
              .map((l) => (
                <Pressable
                  as="button"
                  key={l.code}
                  type="button"
                  onClick={async () => {
                    await setLocale(l.code)
                    setLanguageOpen(false)
                  }}
                  className={l.code === locale ? cm.languageActive : cm.languageOption}
                >
                  {l.name}
                </Pressable>
              ))}
          </Box>
        </Modal>
      )}
    </>
  )
}
