/**
 * VendorCard component (React parity).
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
} from '@molecule/app-angular'
import type { UIClassMap } from '@molecule/app-ui'
import { getClassMap } from '@molecule/app-ui'
import { asTemplate, Avatar } from '@molecule/app-ui-angular'

/** Main flexible body column of a vendor card. */
@Component({
  selector: 'div[mol-vendor-card-body]',
  standalone: true,
  inputs: ['className', 'dataMolId'],
  host: { '[class]': 'classes()', '[attr.data-mol-id]': 'dataMolId ?? null' },
  template: '<ng-content></ng-content>',
})
export class VendorCardBody {
  /** Extra classes on the region. */
  className?: string
  /** Identifier for the region element. */
  dataMolId?: string
  /**
   * Computes the region classes.
   * @returns The class string.
   */
  classes(): string {
    const cm = getClassMap()
    return cm.cn(cm.flex1, cm.stack(2), this.className)
  }
}

/** Semantic header grouping the vendor title and description. */
@Component({
  selector: 'header[mol-vendor-card-header]',
  standalone: true,
  inputs: ['className', 'dataMolId'],
  host: { '[class]': 'classes()', '[attr.data-mol-id]': 'dataMolId ?? null' },
  template: '<ng-content></ng-content>',
})
export class VendorCardHeader {
  /** Extra classes on the region. */
  className?: string
  /** Identifier for the region element. */
  dataMolId?: string
  /**
   * Computes the region classes.
   * @returns The class string.
   */
  classes(): string {
    const cm = getClassMap()
    return cm.cn(cm.stack(0), this.className)
  }
}

/** Vendor name heading inside {@link VendorCardHeader}. */
@Component({
  selector: 'h3[mol-vendor-card-title]',
  standalone: true,
  inputs: ['className', 'dataMolId'],
  host: { '[class]': 'classes()', '[attr.data-mol-id]': 'dataMolId ?? null' },
  template: '<ng-content></ng-content>',
})
export class VendorCardTitle {
  /** Extra classes on the region. */
  className?: string
  /** Identifier for the region element. */
  dataMolId?: string
  /**
   * Computes the region classes.
   * @returns The class string.
   */
  classes(): string {
    const cm = getClassMap()
    return cm.cn(cm.textSize('lg'), cm.fontWeight('bold'), this.className)
  }
}

/** Vendor tagline or short description inside {@link VendorCardHeader}. */
@Component({
  selector: 'p[mol-vendor-card-description]',
  standalone: true,
  inputs: ['className', 'dataMolId'],
  host: { '[class]': 'classes()', '[attr.data-mol-id]': 'dataMolId ?? null' },
  template: '<ng-content></ng-content>',
})
export class VendorCardDescription {
  /** Extra classes on the region. */
  className?: string
  /** Identifier for the region element. */
  dataMolId?: string
  /**
   * Computes the region classes.
   * @returns The class string.
   */
  classes(): string {
    const cm = getClassMap()
    return cm.cn(cm.textSize('sm'), this.className)
  }
}

/** Wrapping metadata row for ratings, tenure, and badges. */
@Component({
  selector: 'div[mol-vendor-card-meta]',
  standalone: true,
  inputs: ['className', 'dataMolId'],
  host: { '[class]': 'classes()', '[attr.data-mol-id]': 'dataMolId ?? null' },
  template: '<ng-content></ng-content>',
})
export class VendorCardMeta {
  /** Extra classes on the region. */
  className?: string
  /** Identifier for the region element. */
  dataMolId?: string
  /**
   * Computes the region classes.
   * @returns The class string.
   */
  classes(): string {
    const cm = getClassMap()
    return cm.cn(cm.flex({ align: 'center', gap: 'sm', wrap: 'wrap' }), this.className)
  }
}

/** Action row for follow, message, or shop controls. */
@Component({
  selector: 'div[mol-vendor-card-actions]',
  standalone: true,
  inputs: ['className', 'dataMolId'],
  host: { '[class]': 'classes()', '[attr.data-mol-id]': 'dataMolId ?? null' },
  template: '<ng-content></ng-content>',
})
export class VendorCardActions {
  /** Extra classes on the region. */
  className?: string
  /** Identifier for the region element. */
  dataMolId?: string
  /**
   * Computes the region classes.
   * @returns The class string.
   */
  classes(): string {
    const cm = getClassMap()
    return cm.cn(cm.flex({ align: 'center', gap: 'sm' }), this.className)
  }
}

/**
 * VendorCard component.
 *
 * Vendor / seller / agent profile card — Avatar/logo + name + tagline +
 * rating/review count + member-since + badges + actions row. Used in
 * marketplaces, agent directories, multi-tenant catalogs. The host IS the
 * Card's root `<div>` (`div[mol-vendor-card]` wearing `cm.card({ variant:
 * 'elevated' })` + `cm.cardPadding('md')`), matching React's root exactly;
 * `onClick` is a native `(click)` on the host, with no keyboard handler or
 * role — put primary navigation in `actions` buttons for accessibility.
 * `rating` renders a single ★ plus the number (`toFixed(1)`), not a
 * five-star row; `reviewCount` renders only when `rating` is also set. When
 * `name` is not a plain string the Avatar alt falls back to hardcoded
 * 'Vendor'. Same props, same DOM as `@molecule/app-vendor-card-react`'s
 * `VendorCard`. Node-valued `name`, `description`, `memberSince`, `badges`
 * and `actions` content is projected (`[slot=<name>]`); a string or number
 * input renders as text. The optional wrappers (`description`, `memberSince`,
 * `actions`) stay in the template so their `<ng-content>` always captures, and
 * leave the page while they render neither a text input nor a projection, as
 * React renders no wrapper for a falsy prop.
 */
@Component({
  selector: 'div[mol-vendor-card]',
  standalone: true,
  hostDirectives: [MolPlacement],
  imports: [Avatar, NgTemplateOutlet],
  inputs: [
    'children',
    'name',
    'logoSrc',
    'description',
    'rating',
    'reviewCount',
    'memberSince',
    'badges',
    'actions',
    'className',
  ],
  host: {
    '[class]': 'classes()',
  },
  // prettier-ignore
  template: `<div #legacyRow [class]="cm().flex({ align: 'start', gap: 'md' })">
    <div mol-avatar [src]="logoSrc" [alt]="displayName()" [name]="displayName()" [size]="'lg'"></div>
    <div [class]="cm().cn(cm().flex1, cm().stack(2))">
      <header>
        <h3 #nameEl [class]="cm().cn(cm().textSize('lg'), cm().fontWeight('bold'))">@if (hasName) {<ng-container>{{ name }}</ng-container>}<ng-content select="[slot=name]" /></h3><p #descriptionEl [class]="cm().textSize('sm')">@if (hasDescription) {<ng-container>{{ description }}</ng-container>}<ng-content select="[slot=description]" /></p>
      </header>
      <div [class]="cm().flex({ align: 'center', gap: 'sm', wrap: 'wrap' })">@if (hasRating) {<span [class]="ratingClass()"><span aria-hidden="true">★</span><span [class]="cm().fontWeight('semibold')">{{ ratingText() }}</span>@if (hasReviewCount) {<span>{{ reviewText() }}</span>}</span>}<span #memberSinceEl [class]="cm().textSize('xs')">· @if (hasMemberSince) {<ng-container>{{ memberSince }}</ng-container>}<ng-content select="[slot=memberSince]" /></span><span #badgesWrap>@if (hasBadges) {<ng-container>{{ badges }}</ng-container>}<ng-content select="[slot=badges]" /></span></div><div #actionsEl [class]="cm().flex({ align: 'center', gap: 'sm' })">@if (hasActions) {<ng-container>{{ actions }}</ng-container>}<ng-content select="[slot=actions]" /></div>
    </div>
  </div><span #defaultContent><ng-content></ng-content>@if (childrenTemplate(); as tpl) {<ng-container [ngTemplateOutlet]="tpl" />}{{ childrenText() }}</span>`,
})
export class VendorCard {
  /** Content supplied as an input or projected inside the card. */
  children?: unknown
  /** Vendor / seller display name: text, or `[slot=name]` content. */
  name?: unknown
  /** Optional logo URL — falls back to Avatar text initials. */
  logoSrc?: string
  /** Tagline / one-liner: text, or `[slot=description]` content. */
  description?: unknown
  /** 0-5 average rating. */
  rating?: number
  /** Total review count. */
  reviewCount?: number
  /** Member-since date display: text, or `[slot=memberSince]` content. */
  memberSince?: unknown
  /** Optional badges row: text, or `[slot=badges]` content. */
  badges?: unknown
  /** Right-side actions: text, or `[slot=actions]` content. */
  actions?: unknown
  /** Extra classes. */
  className?: string

  /** The legacy flex row (omitted in children-only composition). */
  @ViewChild('legacyRow', { static: true }) private legacyRow?: ElementRef<HTMLDivElement>
  /** The name heading. */
  @ViewChild('nameEl', { static: true }) private nameEl?: ElementRef<HTMLHeadingElement>
  /** The description paragraph (its text input or projected slot decides its presence). */
  @ViewChild('descriptionEl', { static: true })
  private descriptionEl?: ElementRef<HTMLParagraphElement>
  /** The member-since span (its text input or projected slot decides its presence). */
  @ViewChild('memberSinceEl', { static: true })
  private memberSinceEl?: ElementRef<HTMLSpanElement>
  /** Capture wrapper for badges, unwrapped directly into the meta row. */
  @ViewChild('badgesWrap', { static: true }) private badgesWrap?: ElementRef<HTMLSpanElement>
  /** The actions row (its text input or projected slot decides its presence). */
  @ViewChild('actionsEl', { static: true }) private actionsEl?: ElementRef<HTMLDivElement>
  /** Capture wrapper for default projected content, unwrapped into the host. */
  @ViewChild('defaultContent', { static: true })
  private defaultContent?: ElementRef<HTMLSpanElement>

  /**
   * Keeps each optional wrapper on the page only while it renders a text input
   * or projected `[slot=<name>]` content, re-decided whenever either changes
   * (a slot taken away and given back included). React renders no wrapper when
   * its prop is falsy. The member-since span's own `·` prefix is not content.
   */
  constructor() {
    usePlacement((hasContent) => {
      const content = this.defaultContent?.nativeElement
      const composed = hasContent(content)
      const nameEl = this.nameEl?.nativeElement
      const hasNameSlot =
        (this.hasName && this.name !== '') || (nameEl ? hasContent(nameEl) : false)
      const description = this.descriptionEl?.nativeElement
      const hasDesc = this.hasDescription || (description ? hasContent(description) : false)
      setElementPresent(description, hasDesc)
      const memberSince = this.memberSinceEl?.nativeElement
      const hasMS = this.hasMemberSince || (memberSince ? hasContent(memberSince, 1) : false)
      setElementPresent(memberSince, hasMS)
      const badges = this.badgesWrap?.nativeElement
      const hasBadgesContent = this.hasBadges || (badges ? hasContent(badges) : false)
      setElementPresent(badges, false)
      placeContentBefore(badges, badges)
      const actions = this.actionsEl?.nativeElement
      const hasAct = this.hasActions || (actions ? hasContent(actions) : false)
      setElementPresent(actions, hasAct)

      const hasLegacy =
        hasNameSlot ||
        hasDesc ||
        this.logoSrc !== undefined ||
        this.hasRating ||
        this.hasReviewCount ||
        hasMS ||
        hasBadgesContent ||
        hasAct
      setElementPresent(this.legacyRow?.nativeElement, !composed || hasLegacy)
      setElementPresent(content, false)
      placeContentBefore(content, content)
    })
  }

  /**
   * Returns `children` when passed as a `TemplateRef`.
   * @returns The template ref, or null.
   */
  childrenTemplate(): TemplateRef<unknown> | null {
    return asTemplate(this.children)
  }

  /**
   * Returns `children` as text when passed as a string or number.
   * @returns The text string.
   */
  childrenText(): string {
    if (typeof this.children === 'string') return this.children
    if (typeof this.children === 'number') return String(this.children)
    return ''
  }

  /**
   * The current class map.
   * @returns The UIClassMap.
   */
  cm(): UIClassMap {
    return getClassMap()
  }

  /**
   * Computes the Card root class list (Card's elevated variant and md
   * padding defaults, plus the extra classes).
   * @returns The class string.
   */
  classes(): string {
    return this.cm().cn(
      this.cm().card({ variant: 'elevated' }),
      this.cm().cardPadding('md'),
      this.className,
    )
  }

  /**
   * The avatar row's class.
   * @returns The class string.
   */
  avatarRowClass(): string {
    return this.cm().flex({ align: 'start', gap: 'md' })
  }

  /**
   * The body column's class.
   * @returns The class string.
   */
  bodyClass(): string {
    return this.cm().cn(this.cm().flex1, this.cm().stack(2))
  }

  /**
   * The name heading's class.
   * @returns The class string.
   */
  headingClass(): string {
    return this.cm().cn(this.cm().textSize('lg'), this.cm().fontWeight('bold'))
  }

  /**
   * The description paragraph's class.
   * @returns The class string.
   */
  descriptionClass(): string {
    return this.cm().textSize('sm')
  }

  /**
   * The rating / badges row's class.
   * @returns The class string.
   */
  metaRowClass(): string {
    return this.cm().flex({ align: 'center', gap: 'sm', wrap: 'wrap' })
  }

  /**
   * The rating chip's class.
   * @returns The class string.
   */
  ratingClass(): string {
    return this.cm().cn(this.cm().flex({ align: 'center', gap: 'xs' }), this.cm().textSize('sm'))
  }

  /**
   * The member-since text's class.
   * @returns The class string.
   */
  memberSinceClass(): string {
    return this.cm().textSize('xs')
  }

  /**
   * The actions row's class.
   * @returns The class string.
   */
  actionsClass(): string {
    return this.cm().flex({ align: 'center', gap: 'sm' })
  }

  /**
   * The Avatar's alt/name (React's `typeof name === 'string' ? name :
   * 'Vendor'`).
   * @returns The display name.
   */
  displayName(): string {
    return typeof this.name === 'string' ? this.name : 'Vendor'
  }

  /**
   * The formatted rating, one decimal place (React's `rating.toFixed(1)`).
   * @returns The rating text.
   */
  ratingText(): string {
    return (this.rating ?? 0).toFixed(1)
  }

  /**
   * The review count in parentheses (React's `({reviewCount})`).
   * @returns The review count text.
   */
  reviewText(): string {
    return `(${this.reviewCount})`
  }

  /**
   * Whether a text name input is present (a projected name is not).
   * @returns True when the name renders as text.
   */
  get hasName(): boolean {
    return this.name !== undefined && this.name !== null
  }

  /**
   * Whether the description renders as text: React's `description && …`
   * truthiness.
   * @returns True when the tagline text shows.
   */
  get hasDescription(): boolean {
    return this.description !== undefined && this.description !== null && this.description !== ''
  }

  /**
   * Whether a rating renders: React's `rating !== undefined` (a zero rating
   * still renders).
   * @returns True when the ★ chip shows.
   */
  get hasRating(): boolean {
    return this.rating !== undefined
  }

  /**
   * Whether the review count renders: React's `reviewCount !== undefined`,
   * only inside a rating.
   * @returns True when the count shows.
   */
  get hasReviewCount(): boolean {
    return this.reviewCount !== undefined
  }

  /**
   * Whether the member-since text renders: React's `memberSince && …`
   * truthiness.
   * @returns True when the date text shows.
   */
  get hasMemberSince(): boolean {
    return this.memberSince !== undefined && this.memberSince !== null && this.memberSince !== ''
  }

  /**
   * Whether the badges text renders: React's `badges && …` truthiness (the
   * `[slot=badges]` projection renders regardless).
   * @returns True when the badges text shows.
   */
  get hasBadges(): boolean {
    return this.badges !== undefined && this.badges !== null && this.badges !== ''
  }

  /**
   * Whether the actions text renders: React's `actions && …` truthiness.
   * @returns True when the actions text shows.
   */
  get hasActions(): boolean {
    return this.actions !== undefined && this.actions !== null && this.actions !== ''
  }
}
