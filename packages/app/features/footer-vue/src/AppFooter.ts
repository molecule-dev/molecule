/**
 * Vue app-shell footer — About link, Privacy/Terms modals, language picker,
 * version.
 *
 * @module
 */

import { defineComponent, h, type PropType, ref, type VNodeChild, watch } from 'vue'

import { getClassMap, type ModalProps } from '@molecule/app-ui'
import { Icon, Modal } from '@molecule/app-ui-vue'
import { Link, useTranslation, useVersion } from '@molecule/app-vue'

import type { AppFooterLoadContent, AppFooterVariant, LegalDocumentKey } from './types.js'

/**
 * HTML-escapes an interpolation value before it enters a translation whose
 * result is rendered as HTML (`innerHTML`). Vue escapes text children
 * automatically but NOT values interpolated into HTML strings — an `appName`
 * containing markup would otherwise execute inside the legal content.
 *
 * @param value - The raw interpolation value.
 * @returns The escaped value.
 */
const escapeHtml = (value: string): string =>
  value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;')

/**
 * Whether an href is an external URL (rendered as a plain `target="_blank"`
 * anchor) rather than an in-app path (rendered as a router link).
 *
 * @param href - The href to test.
 * @returns True for `http`/`https` URLs.
 */
const isExternalHref = (href: string): boolean => /^https?:\/\//i.test(href)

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
 * catalog with an honest `footer.legalNotConfigured` fallback. When
 * `onDocumentChange` is provided, in-document links pointing to the app's own
 * Privacy Policy or Terms of Service switch documents in-place instead of
 * opening a new tab.
 *
 * @param props - Component props (see {@link LegalModalProps}).
 * @returns The legal modal component.
 */
export const LegalModal = defineComponent({
  name: 'LegalModal',
  props: {
    document: {
      type: String as PropType<LegalDocumentKey | null>,
      default: null,
    },
    onClose: {
      type: Function as PropType<() => void>,
      required: true,
    },
    appName: {
      type: String,
      required: true,
    },
    siteHref: {
      type: String,
      default: undefined,
    },
    onDocumentChange: {
      type: Function as PropType<(document: LegalDocumentKey) => void>,
      default: undefined,
    },
    loadContent: {
      type: Function as PropType<AppFooterLoadContent>,
      default: undefined,
    },
    title: {
      type: String,
      default: undefined,
    },
    size: {
      type: String as PropType<ModalProps['size']>,
      default: 'lg',
    },
    className: String,
    children: null,
  },
  setup(props, { slots }) {
    const cm = getClassMap()
    const { t } = useTranslation()
    const loadedDoc = ref<LegalDocumentKey | null>(null)

    watch(
      () => [props.document, props.loadContent] as const,
      ([doc, loader], _prev, onCleanup) => {
        if (!doc) {
          loadedDoc.value = null
          return
        }
        if (!loader) return
        let cancelled = false
        onCleanup(() => {
          cancelled = true
        })
        void Promise.resolve(loader(doc)).finally(() => {
          if (!cancelled) loadedDoc.value = doc
        })
      },
      { immediate: true },
    )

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

    return (): VNodeChild => {
      // Keep the previously loaded document displayed while switching so the modal
      // transitions smoothly in-place without flashing closed.
      const displayedDoc =
        props.document === null ? null : props.loadContent ? loadedDoc.value : props.document
      const isOpen = displayedDoc !== null
      const resolvedTitle =
        props.title ??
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
      const html = isOpen
        ? t(contentKey, { appName: escapeHtml(props.appName) }, { defaultValue: '' })
        : ''
      const defaultChildren: VNodeChild[] = slots.default
        ? slots.default()
        : props.children !== undefined && props.children !== null
          ? [props.children]
          : []

      return h(
        Modal,
        {
          open: isOpen,
          onClose: props.onClose,
          title: resolvedTitle,
          size: props.size,
          className: props.className,
        },
        {
          default: () => [
            html.trim()
              ? h('div', {
                  class: cm.prose,
                  innerHTML: html,
                  onClick: props.onDocumentChange ? handleBodyClick : undefined,
                })
              : h('p', { class: cm.prose }, legalNotConfigured),
            ...defaultChildren,
          ],
        },
      )
    }
  },
})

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
 *
 * Vue counterpart of `@molecule/app-footer-react`'s `AppFooter` — the same
 * props (React names), the same DOM for the same input.
 *
 * @param props - Component props (see {@link AppFooterProps}).
 * @returns The footer component.
 */
export const AppFooter = defineComponent({
  name: 'AppFooter',
  props: {
    appName: {
      type: String,
      required: true,
    },
    aboutHref: {
      type: String,
      default: undefined,
    },
    variant: {
      type: String as PropType<AppFooterVariant>,
      default: 'bar',
    },
    legalMode: {
      type: String as PropType<'modal' | 'route' | 'none'>,
      default: 'modal',
    },
    loadContent: {
      type: Function as PropType<AppFooterLoadContent>,
      default: undefined,
    },
    privacyTo: {
      type: String,
      default: '/privacy',
    },
    termsTo: {
      type: String,
      default: '/terms',
    },
    showLanguage: {
      type: [Boolean, String] as PropType<boolean | 'auto'>,
      default: 'auto',
    },
    version: {
      type: [String, Boolean] as PropType<string | false>,
      default: undefined,
    },
    className: String,
    dataMolId: String,
    children: null,
  },
  setup(props, { slots }) {
    const cm = getClassMap()
    const { t, locale, setLocale, locales } = useTranslation()
    const { state: versionState } = useVersion()
    const legalDoc = ref<LegalDocumentKey | null>(null)
    const languageOpen = ref(false)

    /** Opens the privacy policy modal. */
    const openPrivacy = (): void => {
      legalDoc.value = 'privacyPolicy'
    }

    /** Opens the terms of service modal. */
    const openTerms = (): void => {
      legalDoc.value = 'termsOfService'
    }

    /**
     * Switches the locale, then closes the language picker.
     *
     * @param code - The locale code to switch to.
     */
    const selectLocale = async (code: string): Promise<void> => {
      await setLocale(code)
      languageOpen.value = false
    }

    return (): VNodeChild => {
      const resolvedVersion =
        props.version === false
          ? null
          : t(
              'footer.version',
              {
                version:
                  typeof props.version === 'string'
                    ? props.version
                    : versionState.value.version || '1.0.0',
              },
              { defaultValue: 'v{{version}}' },
            )

      const languageVisible =
        props.showLanguage === true || (props.showLanguage === 'auto' && locales.value.length > 1)

      const footerClasses =
        props.variant === 'inline'
          ? cm.cn(
              cm.w('full'),
              cm.flex({ wrap: 'wrap', align: 'center', justify: 'around', gap: 'xs' }),
              cm.sp('p', 1),
              cm.textSize('xs'),
              cm.textMuted,
              props.className,
            )
          : cm.cn(cm.footerBar, props.className)

      const aboutLabel = t(
        'footer.about',
        { appName: props.appName },
        {
          defaultValue: 'About {{appName}}',
        },
      )

      const privacyLabel = t('footer.privacyPolicy', {}, { defaultValue: 'Privacy Policy' })
      const termsLabel = t('footer.termsOfService', {}, { defaultValue: 'Terms of Service' })
      const languageLabel = t('footer.language', {}, { defaultValue: 'Language' })

      /**
       * Renders a legal link in route mode: external `http(s)` URLs as a plain
       * `target="_blank"` anchor, in-app paths as a router `Link`.
       *
       * @param target - Route path or external URL.
       * @param label - Localized link text.
       * @returns The link node.
       */
      const renderLegalRouteLink = (target: string, label: string): VNodeChild =>
        isExternalHref(target)
          ? h(
              'a',
              {
                href: target,
                target: '_blank',
                rel: 'noopener noreferrer',
                class: cm.footerButton,
              },
              label,
            )
          : h(Link, { to: target, class: cm.footerButton }, () => label)

      const aboutLink: VNodeChild[] = props.aboutHref
        ? [
            isExternalHref(props.aboutHref)
              ? h(
                  'a',
                  {
                    href: props.aboutHref,
                    target: '_blank',
                    rel: 'noopener noreferrer',
                    class: cm.footerLink,
                  },
                  aboutLabel,
                )
              : h(Link, { to: props.aboutHref, class: cm.footerLink }, () => aboutLabel),
          ]
        : []

      const legalLinks: VNodeChild[] =
        props.legalMode === 'modal'
          ? [
              h('button', { type: 'button', onClick: openPrivacy, class: cm.footerButton }, [
                privacyLabel,
              ]),
              h('button', { type: 'button', onClick: openTerms, class: cm.footerButton }, [
                termsLabel,
              ]),
            ]
          : props.legalMode === 'route'
            ? [
                renderLegalRouteLink(props.privacyTo, privacyLabel),
                renderLegalRouteLink(props.termsTo, termsLabel),
              ]
            : []

      const defaultChildren: VNodeChild[] = slots.default
        ? slots.default()
        : props.children !== undefined && props.children !== null
          ? [props.children]
          : []

      // A fragment, exactly like React's `<>…</>`: the footer, the privacy /
      // terms modals and the language modal are SIBLINGS — no wrapper element.
      return [
        // `<footer>` (contentinfo landmark), not a bare <section> — axe's
        // `region` rule requires all page content inside landmarks, and
        // screen-reader users jump to the footer by landmark.
        h('footer', { class: footerClasses, 'data-mol-id': props.dataMolId }, [
          ...aboutLink,
          ...legalLinks,
          ...(languageVisible
            ? [
                h(
                  'button',
                  {
                    type: 'button',
                    onClick: () => {
                      languageOpen.value = true
                    },
                    class: cm.footerButton,
                    'aria-label': languageLabel,
                  },
                  [
                    h(Icon, { name: 'globe', size: 14 }),
                    ' ',
                    locales.value.find((l) => l.code === locale.value)?.name,
                  ],
                ),
              ]
            : []),
          ...(resolvedVersion !== null
            ? [h('span', { class: cm.footerLink }, resolvedVersion)]
            : []),
          ...defaultChildren,
        ]),
        ...(props.legalMode === 'modal'
          ? [
              h(LegalModal, {
                document: legalDoc.value,
                onDocumentChange: (doc: LegalDocumentKey) => {
                  legalDoc.value = doc
                },
                onClose: () => {
                  legalDoc.value = null
                },
                appName: props.appName,
                siteHref: props.aboutHref,
                loadContent: props.loadContent,
              }),
            ]
          : []),
        ...(languageVisible
          ? [
              h(
                Modal,
                {
                  open: languageOpen.value,
                  onClose: () => {
                    languageOpen.value = false
                  },
                  title: languageLabel,
                  size: 'lg',
                },
                {
                  default: () => [
                    h(
                      'div',
                      { class: cm.languageGrid },
                      [...locales.value]
                        .sort((a, b) => a.name.localeCompare(b.name))
                        .map((l) =>
                          h(
                            'button',
                            {
                              key: l.code,
                              type: 'button',
                              onClick: () => selectLocale(l.code),
                              class:
                                l.code === locale.value ? cm.languageActive : cm.languageOption,
                            },
                            l.name,
                          ),
                        ),
                    ),
                  ],
                },
              ),
            ]
          : []),
      ]
    }
  },
})
