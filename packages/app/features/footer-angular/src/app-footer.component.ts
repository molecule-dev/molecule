/**
 * AppFooter component (React parity).
 *
 * @module
 */

import {
  ChangeDetectorRef,
  Component,
  effect,
  ElementRef,
  EventEmitter,
  inject,
  Output,
  signal,
} from '@angular/core'
import { DomSanitizer, type SafeHtml } from '@angular/platform-browser'

import {
  Link,
  MolPlacement,
  placeContentBefore,
  setElementPresent,
  usePlacement,
  useTranslation,
  useVersion,
} from '@molecule/app-angular'
import type { IconName } from '@molecule/app-icons'
import type { ModalProps, UIClassMap } from '@molecule/app-ui'
import { getClassMap } from '@molecule/app-ui'
import { Icon, Modal } from '@molecule/app-ui-angular'

import { escapeHtml } from './escape-html.js'
import type { AppFooterLoadContent, AppFooterVariant, LegalDocumentKey } from './types.js'

/** Most cached trusted-HTML values kept at once (two modals need two; the cap bounds misuse). */
const TRUSTED_CACHE_LIMIT = 8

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
 * `(documentChange)` is bound, in-document links pointing to the app's own
 * Privacy Policy or Terms of Service switch documents in-place instead of
 * opening a new tab, resetting modal scroll positions to the top.
 */
@Component({
  selector: 'mol-legal-modal',
  standalone: true,
  imports: [Modal],
  hostDirectives: [MolPlacement],
  inputs: ['document', 'appName', 'siteHref', 'loadContent', 'title', 'size', 'className'],
  outputs: ['close', 'documentChange'],
  template: `<mol-modal
    [open]="isOpen()"
    [title]="resolvedTitle()"
    [size]="size ?? 'lg'"
    [className]="className"
    (close)="close.emit()"
  >
    @if (hasLegalHtml(docHtml())) {
      <div
        [class]="proseClasses()"
        [innerHTML]="legalTrusted(docHtml())"
        (click)="handleBodyClick($event)"
      ></div>
    } @else {
      <p [class]="proseClasses()">{{ legalNotConfigured() }}</p>
    }
    <ng-content></ng-content>
  </mol-modal>`,
})
export class LegalModal {
  /** Signal backing the `document` input. */
  private readonly docSignal = signal<LegalDocumentKey | null>(null)
  /** Signal backing the `loadContent` input. */
  private readonly loadContentSignal = signal<AppFooterLoadContent | undefined>(undefined)
  /** Most recently preloaded document when `loadContent` is supplied. */
  private readonly loadedDoc = signal<LegalDocumentKey | null>(null)

  /**
   * Which legal document to display, or `null` when closed.
   * @param value - The target document key or `null`.
   */
  set document(value: LegalDocumentKey | null) {
    this.docSignal.set(value ?? null)
  }

  /**
   * The active legal document key, or `null` when closed.
   * @returns The current document key or `null`.
   */
  get document(): LegalDocumentKey | null {
    return this.docSignal()
  }

  /** Display name interpolated into the legal document copy (`{{appName}}`). */
  appName = ''
  /** Optional site URL used to recognize same-site legal cross-links. */
  siteHref?: string

  /**
   * Optional lazy preloader called before displaying the modal body.
   * @param value - The preloader callback.
   */
  set loadContent(value: AppFooterLoadContent | undefined) {
    this.loadContentSignal.set(value)
  }

  /**
   * Optional lazy preloader callback.
   * @returns The preloader callback, if supplied.
   */
  get loadContent(): AppFooterLoadContent | undefined {
    return this.loadContentSignal()
  }

  /** Optional modal title overriding the default localized title. */
  title?: string
  /** Modal size. Defaults to `'lg'`. */
  size?: ModalProps['size']
  /** Extra classes applied to the underlying `<mol-modal>`. */
  className?: string

  /** Emitted when the modal is dismissed (React's `onClose`). */
  @Output() readonly close = new EventEmitter<void>()
  /** Emitted when a same-site legal cross-link switches documents in-place (React's `onDocumentChange`). */
  @Output() readonly documentChange = new EventEmitter<LegalDocumentKey>()

  /** Reactive translation, read in the injection context. */
  private readonly i18n = useTranslation()
  private readonly sanitizer = inject(DomSanitizer)
  private readonly cdr = inject(ChangeDetectorRef)
  private readonly trustedCache = new Map<string, SafeHtml>()
  private readonly host: ElementRef<HTMLElement> = inject(ElementRef)

  private readonly loadEffect = effect((onCleanup) => {
    const doc = this.docSignal()
    const loader = this.loadContentSignal()
    if (!doc) {
      this.loadedDoc.set(null)
      return
    }
    if (!loader) return
    let cancelled = false
    onCleanup(() => {
      cancelled = true
    })
    void Promise.resolve(loader(doc)).finally(() => {
      if (!cancelled) {
        this.loadedDoc.set(doc)
        this.cdr.markForCheck()
      }
    })
  })

  constructor() {
    usePlacement(() => {
      placeContentBefore(this.host.nativeElement, this.host.nativeElement)
      setElementPresent(this.host.nativeElement, false)
    })
  }

  /**
   * The current class map.
   * @returns The UIClassMap.
   */
  cm(): UIClassMap {
    return getClassMap()
  }

  /**
   * The document currently displayed (keeps the previously loaded document
   * visible while switching so the modal transitions smoothly in-place).
   * @returns The displayed document key, or `null` when closed.
   */
  displayedDoc(): LegalDocumentKey | null {
    const doc = this.docSignal()
    if (doc === null) return null
    return this.loadContentSignal() ? this.loadedDoc() : doc
  }

  /**
   * Whether the underlying modal is open.
   * @returns True when a document is ready to display.
   */
  isOpen(): boolean {
    return this.displayedDoc() !== null
  }

  /**
   * Resolved modal title.
   * @returns The explicit `title` or localized Privacy Policy / Terms of Service heading.
   */
  resolvedTitle(): string {
    if (this.title !== undefined) return this.title
    return this.displayedDoc() === 'termsOfService'
      ? this.i18n.t('footer.termsOfService', {}, { defaultValue: 'Terms of Service' })
      : this.i18n.t('footer.privacyPolicy', {}, { defaultValue: 'Privacy Policy' })
  }

  /**
   * The legal content's class (`cm.prose`).
   * @returns The class string.
   */
  proseClasses(): string {
    return this.cm().cn(this.cm().prose)
  }

  /**
   * The honest placeholder shown while no legal content is registered.
   * @returns The placeholder text.
   */
  legalNotConfigured(): string {
    return this.i18n.t(
      'footer.legalNotConfigured',
      {},
      {
        defaultValue: 'This content has not been configured yet. The app owner must provide it.',
      },
    )
  }

  /**
   * Raw HTML for the displayed legal document with `appName` HTML-escaped.
   * @returns The raw HTML string, or empty when closed or unconfigured.
   */
  docHtml(): string {
    const doc = this.displayedDoc()
    if (!doc) return ''
    const contentKey = doc === 'termsOfService' ? 'content.termsOfService' : 'content.privacyPolicy'
    return this.i18n.t(contentKey, { appName: escapeHtml(this.appName) }, { defaultValue: '' })
  }

  /**
   * Whether a legal HTML string carries non-whitespace content.
   *
   * @param html - The raw HTML string from the catalog.
   * @returns True when non-empty.
   */
  hasLegalHtml(html: string): boolean {
    return html.trim().length > 0
  }

  /**
   * Marks legal HTML as safe for `[innerHTML]` (same trust model as React's
   * catalog-backed rich HTML), memoized by string.
   *
   * @param html - The raw HTML string from the catalog.
   * @returns The trusted value for `[innerHTML]`.
   */
  legalTrusted(html: string): SafeHtml {
    const hit = this.trustedCache.get(html)
    if (hit !== undefined) return hit
    if (this.trustedCache.size >= TRUSTED_CACHE_LIMIT) this.trustedCache.clear()
    const trusted = this.sanitizer.bypassSecurityTrustHtml(html)
    this.trustedCache.set(html, trusted)
    return trusted
  }

  /**
   * Intercepts same-site `/privacy` and `/terms` links inside the legal body
   * when `(documentChange)` is bound, resetting scroll positions and switching
   * documents in-place without hijacking third-party links.
   *
   * @param event - The click event inside the legal body.
   */
  handleBodyClick(event: MouseEvent): void {
    if (!this.documentChange.observed) return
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
    const nextDoc = resolveLegalDocumentLink(href, this.siteHref)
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
    this.documentChange.emit(nextDoc)
  }
}

/**
 * Whether an href points at an external site (React's `isExternalHref`).
 *
 * @param href - The About link target.
 * @returns True when it starts with an `http`/`https` scheme.
 */
const isExternalHref = (href: string): boolean => /^https?:\/\//i.test(href)

/**
 * AppFooter component.
 *
 * App-shell footer — About link, Privacy/Terms modals, language picker,
 * version. React's root is a FRAGMENT (the `<footer>` plus up to three
 * modals portaled into `document.body`), so the host's content renders in front
 * of the host's place and the host itself leaves the page
 * (`placeContentBefore` + `setElementPresent`), matching React's sibling list.
 *
 * The Privacy/Terms modal bodies render whatever HTML the bonded i18n catalog
 * holds under `content.privacyPolicy` / `content.termsOfService` as RAW HTML —
 * React's `dangerouslySetInnerHTML` trust model (the catalog is app-supplied).
 * The `[innerHTML]` binding deliberately BYPASSES Angular's sanitizer
 * (`bypassSecurityTrustHtml`): sanitizing would strip markup and render a
 * different DOM than React. The `appName` interpolated into that HTML is
 * HTML-escaped first, exactly as React does.
 *
 * Until the app registers legal content the modals show the
 * `footer.legalNotConfigured` placeholder — never a silently-blank modal, and
 * never fabricated legal text.
 */
@Component({
  selector: 'mol-app-footer',
  standalone: true,
  imports: [Icon, LegalModal, Link, Modal],
  hostDirectives: [MolPlacement],
  inputs: [
    'appName',
    'aboutHref',
    'variant',
    'legalMode',
    'loadContent',
    'privacyTo',
    'termsTo',
    'showLanguage',
    'version',
    'className',
    'dataMolId',
  ],
  template: `<footer [class]="footerClasses()" [attr.data-mol-id]="dataMolId ?? null">
      @if (aboutHref) {
        @if (isExternalAbout()) {
          <a [href]="aboutHref" target="_blank" rel="noopener noreferrer" [class]="linkClasses()">
            {{ aboutLabel() }}
          </a>
        } @else {
          <a [molLink]="aboutHref" [class]="linkClasses()">
            {{ aboutLabel() }}
          </a>
        }
      }
      @if (isModalMode()) {
        <button type="button" (click)="openPrivacy()" [class]="buttonClasses()">
          {{ privacyLabel() }}
        </button>
        <button type="button" (click)="openTerms()" [class]="buttonClasses()">
          {{ termsLabel() }}
        </button>
      } @else if (isRouteMode()) {
        @if (isExternalPrivacy()) {
          <a
            [href]="privacyToValue()"
            target="_blank"
            rel="noopener noreferrer"
            [class]="buttonClasses()"
          >
            {{ privacyLabel() }}
          </a>
        } @else {
          <a [molLink]="privacyToValue()" [class]="buttonClasses()">
            {{ privacyLabel() }}
          </a>
        }
        @if (isExternalTerms()) {
          <a
            [href]="termsToValue()"
            target="_blank"
            rel="noopener noreferrer"
            [class]="buttonClasses()"
          >
            {{ termsLabel() }}
          </a>
        } @else {
          <a [molLink]="termsToValue()" [class]="buttonClasses()">
            {{ termsLabel() }}
          </a>
        }
      }
      @if (showLanguageButton()) {
        <button
          type="button"
          (click)="openLanguage()"
          [class]="buttonClasses()"
          [attr.aria-label]="languageLabel()"
        >
          <svg mol-icon-root [name]="globeIcon" [size]="14"></svg>
          {{ activeLocaleName() }}
        </button>
      }
      @if (showVersion()) {
        <span [class]="linkClasses()">{{ versionText() }}</span>
      }
      <ng-content></ng-content>
    </footer>
    @if (isModalMode()) {
      <mol-legal-modal
        [document]="legalDoc()"
        (documentChange)="legalDoc.set($event)"
        (close)="closeLegal()"
        [appName]="appName"
        [siteHref]="aboutHref"
        [loadContent]="loadContent"
      ></mol-legal-modal>
    }
    @if (showLanguageButton()) {
      <mol-modal
        [open]="languageOpen()"
        [title]="languageLabel()"
        [size]="'lg'"
        (close)="closeLanguage()"
      >
        <div [class]="gridClasses()">
          @for (locale of sortedLocales(); track locale.code) {
            <button
              type="button"
              (click)="pickLocale(locale.code)"
              [class]="localeOptionClasses(locale.code)"
            >
              {{ locale.name }}
            </button>
          }
        </div>
      </mol-modal>
    }`,
})
export class AppFooter {
  /** Display name interpolated into the "About {{appName}}" link. */
  appName = ''
  /** Optional URL or path for the About link (external `http(s)://` opens a new tab). */
  aboutHref?: string = undefined
  /** Surface/layout variant (`'bar'` by default; `'inline'` omits `cm.footerBar`). */
  variant?: AppFooterVariant = 'bar'
  /** How privacy/terms surfaces are presented (`'modal'` by default). */
  legalMode?: 'modal' | 'route' | 'none' = 'modal'
  /**
   * Optional preloader called immediately before the privacy/terms modals
   * open (an input carrying the function, as React's `loadContent` prop).
   */
  loadContent?: AppFooterLoadContent
  /** Path or external `http(s)` URL for Privacy Policy (defaults to `/privacy` at read time). */
  privacyTo?: string
  /** Path or external `http(s)` URL for Terms of Service (defaults to `/terms` at read time). */
  termsTo?: string
  /** Whether to show the language picker button (`'auto'` by default). */
  showLanguage?: boolean | 'auto' = 'auto'
  /** Optional version string overriding `useVersion().state().version`, or `false` to hide it. */
  version?: string | false
  /** Extra className on the outer `<footer>` (composed with the variant classes). */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string

  /** The glyph before the current locale name. */
  readonly globeIcon: IconName = 'globe'

  /** The active legal document shown in the modal, or `null` when closed. */
  readonly legalDoc = signal<LegalDocumentKey | null>(null)

  /** Whether the language modal is open. */
  readonly languageOpen = signal(false)

  /**
   * i18n state: locale, locale list and the async setter. Its `t` reads the
   * locale, so the view re-renders the text on a locale switch (the static `t`
   * does not).
   */
  readonly i18n = useTranslation()

  /** Version state (the version core's web provider, like React's `useVersion`). */
  readonly versionState = useVersion().state

  /** The component's host element (React renders a fragment, no element of its own). */
  private readonly host: ElementRef<HTMLElement> = inject(ElementRef)

  constructor() {
    // React's root is the fragment (the `<footer>` plus the portalled modals): it renders in
    // front of the host's place and the host leaves the page.
    usePlacement(() => {
      placeContentBefore(this.host.nativeElement, this.host.nativeElement)
      setElementPresent(this.host.nativeElement, false)
    })
  }

  /**
   * The current class map.
   * @returns The UIClassMap.
   */
  cm(): UIClassMap {
    return getClassMap()
  }

  /**
   * The footer's class list (`cm.footerBar` for `'bar'`, transparent inline layout
   * classes for `'inline'`, composed with `className`).
   * @returns The class string.
   */
  footerClasses(): string {
    const cm = this.cm()
    if (this.variant === 'inline') {
      return cm.cn(
        cm.w('full'),
        cm.flex({ wrap: 'wrap', align: 'center', justify: 'around', gap: 'xs' }),
        cm.sp('p', 1),
        cm.textSize('xs'),
        cm.textMuted,
        this.className,
      )
    }
    return cm.cn(cm.footerBar, this.className)
  }

  /**
   * The About link's and version span's class (`cm.footerLink`), through
   * `cn()` so a token that is a function in the bonded map resolves to its
   * string.
   * @returns The class string.
   */
  linkClasses(): string {
    return this.cm().cn(this.cm().footerLink)
  }

  /**
   * The legal buttons'/route links'/language button's class (`cm.footerButton`).
   * @returns The class string.
   */
  buttonClasses(): string {
    return this.cm().cn(this.cm().footerButton)
  }

  /**
   * The language grid's class (`cm.languageGrid`).
   * @returns The class string.
   */
  gridClasses(): string {
    return this.cm().cn(this.cm().languageGrid)
  }

  /**
   * One language option's class: `cm.languageActive` for the active locale,
   * `cm.languageOption` otherwise (React's ternary).
   *
   * @param code - The option's locale code.
   * @returns The class string.
   */
  localeOptionClasses(code: string): string {
    return this.cm().cn(
      code === this.currentLocale() ? this.cm().languageActive : this.cm().languageOption,
    )
  }

  /**
   * Whether privacy/terms render as in-place modals (React's `legalMode` default).
   * @returns True when `legalMode` is `'modal'` or omitted.
   */
  isModalMode(): boolean {
    return (this.legalMode ?? 'modal') === 'modal'
  }

  /**
   * Whether privacy/terms render as links (`legalMode === 'route'`).
   * @returns True only when `legalMode` is `'route'`.
   */
  isRouteMode(): boolean {
    return this.legalMode === 'route'
  }

  /**
   * Whether the About link opens a new tab (external `http(s)://` href).
   * @returns True when the href is external.
   */
  isExternalAbout(): boolean {
    return Boolean(this.aboutHref && isExternalHref(this.aboutHref))
  }

  /**
   * Whether the Privacy Policy link points to an external `http(s)://` URL.
   * @returns True when `privacyTo` is external.
   */
  isExternalPrivacy(): boolean {
    return isExternalHref(this.privacyToValue())
  }

  /**
   * Whether the Terms of Service link points to an external `http(s)://` URL.
   * @returns True when `termsTo` is external.
   */
  isExternalTerms(): boolean {
    return isExternalHref(this.termsToValue())
  }

  /**
   * Whether to show the language picker button and modal (`'auto'` shows them
   * only when more than one locale is registered, matching React).
   * @returns True when the language picker should render.
   */
  showLanguageButton(): boolean {
    const mode = this.showLanguage ?? 'auto'
    return mode === true || (mode === 'auto' && this.i18n.locales().length > 1)
  }

  /**
   * Whether to render the version label (`false` only when `version === false`).
   * @returns True when the version label should render.
   */
  showVersion(): boolean {
    return this.version !== false
  }

  /**
   * The Privacy route path (React's default parameter).
   * @returns The path.
   */
  privacyToValue(): string {
    return this.privacyTo ?? '/privacy'
  }

  /**
   * The Terms route path (React's default parameter).
   * @returns The path.
   */
  termsToValue(): string {
    return this.termsTo ?? '/terms'
  }

  /**
   * The About link's label (`footer.about` with the app name).
   * @returns The label text.
   */
  aboutLabel(): string {
    return this.i18n.t(
      'footer.about',
      { appName: this.appName },
      { defaultValue: 'About {{appName}}' },
    )
  }

  /**
   * The Privacy Policy button/modal-title label.
   * @returns The label text.
   */
  privacyLabel(): string {
    return this.i18n.t('footer.privacyPolicy', {}, { defaultValue: 'Privacy Policy' })
  }

  /**
   * The Terms of Service button/modal-title label.
   * @returns The label text.
   */
  termsLabel(): string {
    return this.i18n.t('footer.termsOfService', {}, { defaultValue: 'Terms of Service' })
  }

  /**
   * The language button's accessible label (also the language modal's title).
   * @returns The label text.
   */
  languageLabel(): string {
    return this.i18n.t('footer.language', {}, { defaultValue: 'Language' })
  }

  /**
   * The version span's text (`footer.version` with the explicit `version` input,
   * the version state, or `'1.0.0'` before the app set one).
   * @returns The version text.
   */
  versionText(): string {
    return this.i18n.t(
      'footer.version',
      {
        version:
          typeof this.version === 'string' ? this.version : this.versionState().version || '1.0.0',
      },
      { defaultValue: 'v{{version}}' },
    )
  }

  /**
   * The active locale's display name (React's `locales.find(...)?.name`).
   * @returns The name, or null when the locale is not registered.
   */
  activeLocaleName(): string | null {
    return this.i18n.locales().find((locale) => locale.code === this.currentLocale())?.name ?? null
  }

  /**
   * The registered locales, sorted by native name (React sorts in render).
   * @returns The sorted locales.
   */
  sortedLocales(): { code: string; name: string }[] {
    return [...this.i18n.locales()].sort((a, b) => a.name.localeCompare(b.name))
  }

  /**
   * The active locale code.
   * @returns The locale code.
   */
  currentLocale(): string {
    return this.i18n.locale()
  }

  /** Opens the Privacy modal. */
  openPrivacy(): void {
    this.legalDoc.set('privacyPolicy')
  }

  /** Opens the Terms modal. */
  openTerms(): void {
    this.legalDoc.set('termsOfService')
  }

  /** Opens the language modal. */
  openLanguage(): void {
    this.languageOpen.set(true)
  }

  /** Closes the active legal modal. */
  closeLegal(): void {
    this.legalDoc.set(null)
  }

  /** Closes the language modal (React's `onClose`). */
  closeLanguage(): void {
    this.languageOpen.set(false)
  }

  /**
   * Switches the locale, then closes the language modal (React's option
   * click). A failed switch surfaces to the caller and leaves the modal open,
   * exactly like React's async handler.
   *
   * @param code - The locale code to switch to.
   */
  async pickLocale(code: string): Promise<void> {
    await this.i18n.setLocale(code)
    this.languageOpen.set(false)
  }
}
