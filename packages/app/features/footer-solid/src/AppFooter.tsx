import type { Component } from 'solid-js'
import { createEffect, createSignal, For, onCleanup, Show } from 'solid-js'

import type { LocaleConfig } from '@molecule/app-i18n'
import { Link, useTranslation, useVersion } from '@molecule/app-solid'
import { getClassMap } from '@molecule/app-ui'
import { Icon, Modal } from '@molecule/app-ui-solid'

import type {
  AppFooterProps,
  AppFooterVariant,
  LegalDocumentKey,
  LegalModalProps,
} from './types.js'
import { escapeHtml, isExternalHref, resolveLegalDocumentLink } from './utilities.js'

/**
 * Reusable in-place legal document modal for Privacy Policy and Terms of Service.
 *
 * Lazily invokes `loadContent` (when supplied) before opening, then renders
 * `content.privacyPolicy` or `content.termsOfService` from the bonded i18n
 * catalog with an honest `footer.legalNotConfigured` fallback. When
 * `onDocumentChange` is provided, in-document links pointing to the app's own
 * Privacy Policy or Terms of Service switch documents in-place instead of
 * opening a new tab.
 *
 * @param props - Component props (see {@link LegalModalProps}).
 * @returns The rendered legal document modal.
 */
export const LegalModal: Component<LegalModalProps> = (props) => {
  const cm = getClassMap()
  const { t } = useTranslation()
  const [loadedDoc, setLoadedDoc] = createSignal<LegalDocumentKey | null>(null)

  createEffect(() => {
    const doc = props.document
    const loader = props.loadContent
    if (!doc) {
      setLoadedDoc(null)
      return
    }
    if (!loader) return
    let cancelled = false
    Promise.resolve(loader(doc)).finally(() => {
      if (!cancelled) setLoadedDoc(doc)
    })
    onCleanup(() => {
      cancelled = true
    })
  })

  // Keep the previously loaded document displayed while switching so the modal
  // transitions smoothly in-place without flashing closed.
  const displayedDoc = (): LegalDocumentKey | null =>
    props.document === null ? null : props.loadContent ? loadedDoc() : props.document
  const isOpen = (): boolean => displayedDoc() !== null

  const resolvedTitle = (): string =>
    props.title ??
    (displayedDoc() === 'termsOfService'
      ? t('footer.termsOfService', {}, { defaultValue: 'Terms of Service' })
      : t('footer.privacyPolicy', {}, { defaultValue: 'Privacy Policy' }))

  const legalNotConfigured = (): string =>
    t(
      'footer.legalNotConfigured',
      {},
      {
        defaultValue: 'This content has not been configured yet. The app owner must provide it.',
      },
    )

  const contentKey = (): string =>
    displayedDoc() === 'termsOfService' ? 'content.termsOfService' : 'content.privacyPolicy'

  /** The legal modal's HTML: the catalog body with the app name escaped. */
  const legalHtml = (): string =>
    isOpen() ? t(contentKey(), { appName: escapeHtml(props.appName) }, { defaultValue: '' }) : ''

  const handleBodyClick = (event: MouseEvent): void => {
    if (!props.onDocumentChange) return
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) {
      return
    }
    const target = event.target as { closest?: (selector: string) => unknown } | null
    const anchor = target?.closest?.('a[href]') as {
      getAttribute?: (name: string) => string | null
      closest?: (selector: string) => unknown
    } | null
    const href = anchor?.getAttribute?.('href')
    if (!href) return
    const nextDoc = resolveLegalDocumentLink(href, props.siteHref)
    if (!nextDoc) return
    event.preventDefault()
    const dialog = anchor?.closest?.('[role="dialog"]') as {
      querySelectorAll?: (selector: string) => Iterable<{ scrollTop: number }>
      scrollTop?: number
    } | null
    if (dialog) {
      if (typeof dialog.scrollTop === 'number') dialog.scrollTop = 0
      if (dialog.querySelectorAll) {
        for (const el of dialog.querySelectorAll('*')) {
          if (el.scrollTop > 0) el.scrollTop = 0
        }
      }
    }
    props.onDocumentChange(nextDoc)
  }

  return (
    <Modal
      open={isOpen()}
      onClose={props.onClose}
      title={resolvedTitle()}
      size={props.size ?? 'lg'}
      className={props.className}
    >
      <Show
        when={legalHtml().trim().length > 0}
        fallback={<p class={cm.prose}>{legalNotConfigured()}</p>}
      >
        <div
          class={cm.prose}
          innerHTML={legalHtml()}
          onClick={props.onDocumentChange ? handleBodyClick : undefined}
        />
      </Show>
      {props.children}
    </Modal>
  )
}

/**
 * App-shell footer — About link, Privacy/Terms modals, language picker,
 * version.
 *
 * Reproduces the Footer pattern that appears in 9 flagship apps with one line
 * of variation (external WEBSITE_URL vs internal /about). Privacy/Terms HTML
 * is loaded lazily through the `loadContent` callback when supplied, then
 * rendered from the bonded i18n catalog (`content.privacyPolicy`,
 * `content.termsOfService`). Those keys are EMPTY by default (the app supplies
 * its real legal HTML); until it does, the modal shows a clear
 * `footer.legalNotConfigured` placeholder rather than a silently-blank modal.
 *
 * This is the Solid counterpart of `@molecule/app-footer-react`: the same
 * props (React names), the same ClassMap tokens, the same i18n keys and
 * English defaults, and the same DOM for the same input.
 *
 * @param props - Component props (see {@link AppFooterProps}).
 * @returns The rendered footer and its modals.
 */
export const AppFooter: Component<AppFooterProps> = (props) => {
  const cm = getClassMap()
  const { t, locale, setLocale, locales } = useTranslation()
  const { state: versionState } = useVersion()
  const [legalDoc, setLegalDoc] = createSignal<LegalDocumentKey | null>(null)
  const [languageOpen, setLanguageOpen] = createSignal(false)

  const variant = (): AppFooterVariant => props.variant ?? 'bar'
  const legalMode = (): 'modal' | 'route' | 'none' => props.legalMode ?? 'modal'
  const privacyTo = (): string => props.privacyTo ?? '/privacy'
  const termsTo = (): string => props.termsTo ?? '/terms'
  const showLanguage = (): boolean | 'auto' => props.showLanguage ?? 'auto'

  const resolvedVersion = (): string | null =>
    props.version === false
      ? null
      : t(
          'footer.version',
          {
            version:
              typeof props.version === 'string' ? props.version : versionState().version || '1.0.0',
          },
          { defaultValue: 'v{{version}}' },
        )

  const languageVisible = (): boolean => {
    const mode = showLanguage()
    return mode === true || (mode === 'auto' && locales().length > 1)
  }

  const footerClasses = (): string =>
    variant() === 'inline'
      ? cm.cn(
          cm.w('full'),
          cm.flex({ wrap: 'wrap', align: 'center', justify: 'around', gap: 'xs' }),
          cm.sp('p', 1),
          cm.textSize('xs'),
          cm.textMuted,
          props.className,
        )
      : cm.cn(cm.footerBar, props.className)

  const aboutLabel = (): string =>
    t('footer.about', { appName: props.appName }, { defaultValue: 'About {{appName}}' })

  /** The current locale's display name (the language button's label). */
  const currentLocaleName = (): string | undefined =>
    locales().find((l) => l.code === locale())?.name

  /** The registered locales, name-sorted (the picker's display order). */
  const sortedLocales = (): LocaleConfig[] =>
    [...locales()].sort((a, b) => a.name.localeCompare(b.name))

  /** Opens the privacy modal. */
  const openPrivacy = (): void => {
    setLegalDoc('privacyPolicy')
  }

  /** Opens the terms modal. */
  const openTerms = (): void => {
    setLegalDoc('termsOfService')
  }

  /**
   * Switches the locale, then closes the picker once the provider has
   * applied it.
   *
   * @param code - The locale code to switch to.
   */
  const pickLocale = async (code: string): Promise<void> => {
    await setLocale(code)
    setLanguageOpen(false)
  }

  return (
    <>
      {/* `<footer>` (contentinfo landmark), not a bare <section> — axe's
          `region` rule requires all page content inside landmarks, and
          screen-reader users jump to the footer by landmark. */}
      <footer class={footerClasses()} data-mol-id={props.dataMolId}>
        {props.aboutHref ? (
          isExternalHref(props.aboutHref) ? (
            <a
              href={props.aboutHref}
              target="_blank"
              rel="noopener noreferrer"
              class={cm.footerLink}
            >
              {aboutLabel()}
            </a>
          ) : (
            <Link to={props.aboutHref} class={cm.footerLink}>
              {aboutLabel()}
            </Link>
          )
        ) : null}
        {legalMode() === 'modal' ? (
          <>
            <button type="button" onClick={openPrivacy} class={cm.footerButton}>
              {t('footer.privacyPolicy', {}, { defaultValue: 'Privacy Policy' })}
            </button>
            <button type="button" onClick={openTerms} class={cm.footerButton}>
              {t('footer.termsOfService', {}, { defaultValue: 'Terms of Service' })}
            </button>
          </>
        ) : legalMode() === 'route' ? (
          <>
            {isExternalHref(privacyTo()) ? (
              <a
                href={privacyTo()}
                target="_blank"
                rel="noopener noreferrer"
                class={cm.footerButton}
              >
                {t('footer.privacyPolicy', {}, { defaultValue: 'Privacy Policy' })}
              </a>
            ) : (
              <Link to={privacyTo()} class={cm.footerButton}>
                {t('footer.privacyPolicy', {}, { defaultValue: 'Privacy Policy' })}
              </Link>
            )}
            {isExternalHref(termsTo()) ? (
              <a href={termsTo()} target="_blank" rel="noopener noreferrer" class={cm.footerButton}>
                {t('footer.termsOfService', {}, { defaultValue: 'Terms of Service' })}
              </a>
            ) : (
              <Link to={termsTo()} class={cm.footerButton}>
                {t('footer.termsOfService', {}, { defaultValue: 'Terms of Service' })}
              </Link>
            )}
          </>
        ) : null}
        {languageVisible() ? (
          <button
            type="button"
            onClick={() => setLanguageOpen(true)}
            class={cm.footerButton}
            aria-label={t('footer.language', {}, { defaultValue: 'Language' })}
          >
            <Icon name="globe" size={14} /> {currentLocaleName()}
          </button>
        ) : null}
        {resolvedVersion() !== null ? <span class={cm.footerLink}>{resolvedVersion()}</span> : null}
        {props.children}
      </footer>
      {legalMode() === 'modal' && (
        <LegalModal
          document={legalDoc()}
          onDocumentChange={setLegalDoc}
          onClose={() => setLegalDoc(null)}
          appName={props.appName}
          siteHref={props.aboutHref}
          loadContent={props.loadContent}
        />
      )}
      {languageVisible() && (
        <Modal
          open={languageOpen()}
          onClose={() => setLanguageOpen(false)}
          title={t('footer.language', {}, { defaultValue: 'Language' })}
          size="lg"
        >
          <div class={cm.languageGrid}>
            <For each={sortedLocales()}>
              {(l) => (
                <button
                  type="button"
                  onClick={() => pickLocale(l.code)}
                  class={l.code === locale() ? cm.languageActive : cm.languageOption}
                >
                  {l.name}
                </button>
              )}
            </For>
          </div>
        </Modal>
      )}
    </>
  )
}
