/**
 * AppShellFooter component (React parity).
 *
 * @module
 */

import { NgTemplateOutlet } from '@angular/common'
import { Component, type ElementRef, type TemplateRef, ViewChild } from '@angular/core'

import {
  MolPlacement,
  placeContentBefore,
  setElementPresent,
  usePlacement,
  useTranslation,
} from '@molecule/app-angular'
import type { UIClassMap } from '@molecule/app-ui'
import { getClassMap } from '@molecule/app-ui'

import { hasText, isNodeTemplate } from './internal.js'
import type { FooterLink } from './types.js'

/** The left-side brand / copyright container of an {@link AppShellFooter}. */
@Component({
  selector: 'div[mol-nav-footer-brand]',
  standalone: true,
  inputs: ['className', 'dataMolId'],
  host: { '[class]': 'classes()', '[attr.data-mol-id]': 'dataMolId ?? null' },
  template: '<ng-content></ng-content>',
})
export class AppShellFooterBrand {
  /** Extra classes on the region. */
  className?: string
  /** Identifier for the region element. */
  dataMolId?: string
  /**
   * Merges the brand container styles with the caller's classes.
   * @returns The region classes.
   */
  classes(): string {
    const cm = getClassMap()
    return cm.cn(cm.flex({ align: 'center', gap: 'sm' }), this.className)
  }
}

/** The copyright notice inside an {@link AppShellFooterBrand}. */
@Component({
  selector: 'span[mol-nav-footer-copyright]',
  standalone: true,
  inputs: ['className', 'dataMolId'],
  host: { '[class]': 'classes()', '[attr.data-mol-id]': 'dataMolId ?? null' },
  template: '<ng-content></ng-content>',
})
export class AppShellFooterCopyright {
  /** Extra classes on the region. */
  className?: string
  /** Identifier for the region element. */
  dataMolId?: string
  /**
   * Merges the copyright styles with the caller's classes.
   * @returns The region classes.
   */
  classes(): string {
    const cm = getClassMap()
    return cm.cn(cm.textSize('xs'), this.className)
  }
}

/** The footer links navigation region of an {@link AppShellFooter}. */
@Component({
  selector: 'nav[mol-nav-footer-links]',
  standalone: true,
  inputs: ['className', 'dataMolId'],
  host: {
    '[class]': 'classes()',
    '[attr.aria-label]': 'navLabel()',
    '[attr.data-mol-id]': 'dataMolId ?? null',
  },
  template: '<ng-content></ng-content>',
})
export class AppShellFooterLinks {
  /** Extra classes on the region. */
  className?: string
  /** Identifier for the region element. */
  dataMolId?: string
  private readonly i18n = useTranslation()
  /**
   * The links nav region's accessible name.
   * @returns The nav label.
   */
  navLabel(): string {
    return this.i18n.t('navChrome.aria.footer', undefined, { defaultValue: 'Footer' })
  }
  /**
   * Merges the footer links styles with the caller's classes.
   * @returns The region classes.
   */
  classes(): string {
    const cm = getClassMap()
    return cm.cn(cm.flex({ align: 'center', gap: 'md', wrap: 'wrap' }), this.className)
  }
}

/** The right-side actions container of an {@link AppShellFooter}. */
@Component({
  selector: 'div[mol-nav-footer-actions]',
  standalone: true,
  inputs: ['className', 'dataMolId'],
  host: { '[class]': 'classes()', '[attr.data-mol-id]': 'dataMolId ?? null' },
  template: '<ng-content></ng-content>',
})
export class AppShellFooterActions {
  /** Extra classes on the region. */
  className?: string
  /** Identifier for the region element. */
  dataMolId?: string
  /**
   * Merges the actions styles with the caller's classes.
   * @returns The region classes.
   */
  classes(): string {
    const cm = getClassMap()
    return cm.cn(cm.flex({ align: 'center', gap: 'sm' }), this.className)
  }
}

/**
 * Bottom page footer shell.
 *
 * All content is optional — apps mix and match logo / copyright / links /
 * right-slot as the design demands. The host IS the `<footer>`
 * (`footer[mol-nav-footer]`), matching React's root exactly. Node props
 * (`logo`, `copyright`, `right`) are projected content (`[slot=<name>]`) or
 * plain string inputs.
 *
 * @remarks
 * Angular projection needs the `<ng-content>` capture point mounted, so the
 * optional copyright span stays in the template and leaves the page when
 * nothing was projected into it, as React's `{copyright && …}` renders no span.
 */
@Component({
  selector: 'footer[mol-nav-footer]',
  standalone: true,
  imports: [NgTemplateOutlet],
  hostDirectives: [MolPlacement],
  inputs: ['children', 'logo', 'copyright', 'links', 'right', 'className'],
  host: { '[class]': 'classes()' },
  template: `<div #brandEl [class]="rowClasses()">
      @if (hasLogo) {
        <ng-container>{{ logo }}</ng-container>
      }
      <span #logoEl><ng-content select="[slot=logo]"></ng-content></span>
      <span #copyrightEl [class]="copyrightClass()">
        @if (hasTextCopyright) {
          <ng-container>{{ copyright }}</ng-container>
        }
        <ng-content select="[slot=copyright]"></ng-content
      ></span>
    </div>
    @if (links && links.length > 0) {
      <nav [attr.aria-label]="navLabel()" [class]="linksClasses()">
        @for (l of links; track $index) {
          <a [attr.href]="l.to ?? '#'" [class]="linkClass()">
            @if (isTemplate(l.label)) {
              <ng-container [ngTemplateOutlet]="asTemplate(l.label)"></ng-container>
            } @else {
              <ng-container>{{ l.label }}</ng-container>
            }
          </a>
        }
      </nav>
    }
    @if (hasRight) {
      <ng-container>{{ right }}</ng-container>
    }
    <ng-content select="[slot=right]"></ng-content>
    <span #defaultContent
      ><ng-content></ng-content>
      @if (isTemplate(children)) {
        <ng-container [ngTemplateOutlet]="asTemplate(children)"></ng-container>
      } @else if (hasChildrenText) {
        <ng-container>{{ children }}</ng-container>
      }
    </span>`,
})
export class AppShellFooter {
  /** Content supplied as an input or projected inside the footer. */
  children?: unknown
  /** Optional brand / logo — a string input or `[slot=logo]` content. */
  logo?: unknown
  /** Optional copyright text — a string input or `[slot=copyright]` content. */
  copyright?: unknown
  /** Footer links — rendered in a row. */
  links?: FooterLink[]
  /** Optional right-side slot — a string input or `[slot=right]` content. */
  right?: unknown
  /** Extra classes. */
  className?: string

  /** The brand / copyright container. */
  @ViewChild('brandEl', { static: true }) private brandEl?: ElementRef<HTMLDivElement>
  /** The projected `[slot=logo]` capture wrapper. */
  @ViewChild('logoEl', { static: true }) private logoEl?: ElementRef<HTMLSpanElement>
  /** The optional copyright span (always in the template; detached while empty). */
  @ViewChild('copyrightEl', { static: true }) private copyrightEl?: ElementRef<HTMLSpanElement>
  /** The projected default children capture wrapper. */
  @ViewChild('defaultContent', { static: true })
  private defaultContent?: ElementRef<HTMLSpanElement>

  /** The i18n handle (locale-reactive), read in an injection context. */
  private readonly i18n = useTranslation()

  /**
   * Keeps the copyright span and brand container on the page only when React
   * renders them, and unwraps projected default children directly inside the footer.
   */
  constructor() {
    usePlacement((hasContent) => {
      const content = this.defaultContent?.nativeElement
      const composed = hasContent(content)
      const logoEl = this.logoEl?.nativeElement
      const hasLogoSlot = logoEl ? hasContent(logoEl) : false
      setElementPresent(logoEl, false)
      placeContentBefore(logoEl, logoEl)
      const copyrightEl = this.copyrightEl?.nativeElement
      const hasCopyright = this.hasTextCopyright || (copyrightEl ? hasContent(copyrightEl) : false)
      setElementPresent(copyrightEl, hasCopyright)
      const brandEl = this.brandEl?.nativeElement
      const hasLegacyBrand = this.hasLogo || hasLogoSlot || hasCopyright
      setElementPresent(brandEl, !composed || hasLegacyBrand)
      setElementPresent(content, false)
      placeContentBefore(content, content)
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
   * The wrapper class list (React's `cm.cn(cm.flex(...), cm.sp(...), cm.sp(...), className)`).
   * @returns The class string.
   */
  classes(): string {
    return this.cm().cn(
      this.cm().flex({ align: 'center', justify: 'between', gap: 'md', wrap: 'wrap' }),
      this.cm().sp('px', 4),
      this.cm().sp('py', 4),
      this.className,
    )
  }

  /**
   * The links nav region's accessible name (prop-free: `t()` > English default).
   * @returns The nav region's label.
   */
  navLabel(): string {
    return this.i18n.t('navChrome.aria.footer', undefined, { defaultValue: 'Footer' })
  }

  /**
   * The logo/copyright row's class list (`cm.flex({ align: 'center', gap: 'sm' })`).
   * @returns The class string.
   */
  rowClasses(): string {
    return this.cm().flex({ align: 'center', gap: 'sm' })
  }

  /**
   * The links nav's class list (`cm.flex({ align: 'center', gap: 'md', wrap: 'wrap' })`).
   * @returns The class string.
   */
  linksClasses(): string {
    return this.cm().flex({ align: 'center', gap: 'md', wrap: 'wrap' })
  }

  /**
   * One footer link's class list (React's `cm.cn(cm.textSize('sm'), cm.link)`).
   * @returns The class string.
   */
  linkClass(): string {
    return this.cm().cn(this.cm().textSize('sm'), this.cm().link)
  }

  /**
   * The copyright span's class list (`cm.textSize('xs')`).
   * @returns The class string.
   */
  copyrightClass(): string {
    return this.cm().textSize('xs')
  }

  /**
   * Whether a text logo input renders (a projected logo is not).
   * @returns True when the logo input renders as text.
   */
  get hasLogo(): boolean {
    return hasText(this.logo)
  }

  /**
   * Whether a text copyright input renders.
   * @returns True when the copyright input renders as text.
   */
  get hasTextCopyright(): boolean {
    return hasText(this.copyright)
  }

  /**
   * Whether a text children input renders.
   * @returns True when the children input renders as text.
   */
  get hasChildrenText(): boolean {
    return hasText(this.children)
  }

  /**
   * Whether a text right-slot input renders.
   * @returns True when the right input renders as text.
   */
  get hasRight(): boolean {
    return hasText(this.right)
  }

  /**
   * Whether the value is a node template.
   * @param value - The prop value.
   * @returns True for a template ref.
   */
  isTemplate(value: unknown): value is TemplateRef<unknown> {
    return isNodeTemplate(value)
  }

  /**
   * The value as a template ref (checked by {@link AppShellFooter.isTemplate} first).
   * @param value - The prop value.
   * @returns The template ref.
   */
  asTemplate(value: unknown): TemplateRef<unknown> {
    return value as TemplateRef<unknown>
  }
}
