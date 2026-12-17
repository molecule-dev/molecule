import { type ReactNode, useState } from 'react'

import { useRichTranslation, useTranslation, useVersion } from '@molecule/app-react'
import { getClassMap } from '@molecule/app-ui'
import { Icon, Modal } from '@molecule/app-ui-react'
import { Anchor, Box, Link, Pressable, RichText, Text } from '@molecule/app-ui-react/elements'

/**
 * The preloader `loadContent` takes: called immediately before the
 * privacy/terms modals open, so an app can lazy-load its legal HTML into the
 * i18n catalog. Only used when `legalMode === 'modal'`.
 */
export type AppFooterLoadContent = (key: 'privacyPolicy' | 'termsOfService') => Promise<void> | void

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
  const tRich = useRichTranslation()
  const { state: versionState } = useVersion()
  const [privacyOpen, setPrivacyOpen] = useState(false)
  const [termsOpen, setTermsOpen] = useState(false)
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

  const legalNotConfigured = t(
    'footer.legalNotConfigured',
    {},
    {
      defaultValue: 'This content has not been configured yet. The app owner must provide it.',
    },
  )

  const renderLegal = (key: string): React.JSX.Element => {
    const nodes = tRich(key, { appName }, { defaultValue: '' })
    // A whitespace entity such as &nbsp; still counts as configured catalog content.
    const hasContent =
      nodes.some((node) => node.kind !== 'text' || node.text.trim()) ||
      (nodes.length > 0 && t(key, { appName }, { defaultValue: '' }).trim())
    return hasContent ? (
      <RichText className={cm.prose} nodes={nodes} />
    ) : (
      <Text as="p" className={cm.prose}>
        {legalNotConfigured}
      </Text>
    )
  }

  const openPrivacy = async (): Promise<void> => {
    if (loadContent) await loadContent('privacyPolicy')
    setPrivacyOpen(true)
  }

  const openTerms = async (): Promise<void> => {
    if (loadContent) await loadContent('termsOfService')
    setTermsOpen(true)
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
        <>
          <Modal
            open={privacyOpen}
            onClose={() => setPrivacyOpen(false)}
            title={t('footer.privacyPolicy', {}, { defaultValue: 'Privacy Policy' })}
            size="lg"
          >
            {renderLegal('content.privacyPolicy')}
          </Modal>
          <Modal
            open={termsOpen}
            onClose={() => setTermsOpen(false)}
            title={t('footer.termsOfService', {}, { defaultValue: 'Terms of Service' })}
            size="lg"
          >
            {renderLegal('content.termsOfService')}
          </Modal>
        </>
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
