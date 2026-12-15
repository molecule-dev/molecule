/**
 * HeroSection component (React parity).
 *
 * @module
 */

import { Component, ElementRef, inject, signal, ViewChild } from '@angular/core'

import {
  heldElement,
  MolPlacement,
  setElementPresent,
  type SlotReader,
  usePlacement,
} from '@molecule/app-angular'
import type { UIClassMap } from '@molecule/app-ui'
import { getClassMap } from '@molecule/app-ui'

/** Text column wrapper for composing a {@link HeroSection}. */
@Component({
  selector: 'div[mol-hero-section-content]',
  standalone: true,
  inputs: ['align', 'className', 'dataMolId'],
  host: {
    '[class]': 'classes()',
    '[attr.data-mol-id]': 'dataMolId ?? null',
  },
  template: `<ng-content></ng-content>`,
})
export class HeroSectionContent {
  /** Horizontal alignment — defaults to `'start'`. */
  align?: 'start' | 'center'
  /** Extra classes. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string

  /**
   * The current class map.
   * @returns The UIClassMap.
   */
  cm(): UIClassMap {
    return getClassMap()
  }

  /**
   * Computes the text column's class list.
   * @returns The class string.
   */
  classes(): string {
    return this.cm().cn(
      this.cm().stack(4),
      this.cm().flex1,
      this.align === 'center' ? this.cm().textCenter : undefined,
      this.className,
    )
  }
}

/** Eyebrow line for composing a {@link HeroSection}. */
@Component({
  selector: 'div[mol-hero-section-eyebrow]',
  standalone: true,
  inputs: ['className', 'dataMolId'],
  host: {
    '[class]': 'classes()',
    '[attr.data-mol-id]': 'dataMolId ?? null',
  },
  template: `<ng-content></ng-content>`,
})
export class HeroSectionEyebrow {
  /** Extra classes. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string

  /**
   * The current class map.
   * @returns The UIClassMap.
   */
  cm(): UIClassMap {
    return getClassMap()
  }

  /**
   * Computes the eyebrow's class list.
   * @returns The class string.
   */
  classes(): string {
    return this.cm().cn(this.cm().textSize('sm'), this.cm().fontWeight('semibold'), this.className)
  }
}

/** Primary headline (`<h1>`) for composing a {@link HeroSection}. */
@Component({
  selector: 'h1[mol-hero-section-title]',
  standalone: true,
  inputs: ['className', 'dataMolId'],
  host: {
    '[class]': 'classes()',
    '[attr.data-mol-id]': 'dataMolId ?? null',
  },
  template: `<ng-content></ng-content>`,
})
export class HeroSectionTitle {
  /** Extra classes. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string

  /**
   * The current class map.
   * @returns The UIClassMap.
   */
  cm(): UIClassMap {
    return getClassMap()
  }

  /**
   * Computes the headline's class list.
   * @returns The class string.
   */
  classes(): string {
    return this.cm().cn(this.cm().textSize('4xl'), this.cm().fontWeight('bold'), this.className)
  }
}

/** Supporting description paragraph for composing a {@link HeroSection}. */
@Component({
  selector: 'p[mol-hero-section-description]',
  standalone: true,
  inputs: ['className', 'dataMolId'],
  host: {
    '[class]': 'classes()',
    '[attr.data-mol-id]': 'dataMolId ?? null',
  },
  template: `<ng-content></ng-content>`,
})
export class HeroSectionDescription {
  /** Extra classes. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string

  /**
   * The current class map.
   * @returns The UIClassMap.
   */
  cm(): UIClassMap {
    return getClassMap()
  }

  /**
   * Computes the description's class list.
   * @returns The class string.
   */
  classes(): string {
    return this.cm().cn(this.cm().textSize('lg'), this.cm().maxW('2xl'), this.className)
  }
}

/** Call-to-action row for composing a {@link HeroSection}. */
@Component({
  selector: 'div[mol-hero-section-actions]',
  standalone: true,
  inputs: ['className', 'dataMolId'],
  host: {
    '[class]': 'classes()',
    '[attr.data-mol-id]': 'dataMolId ?? null',
  },
  template: `<ng-content></ng-content>`,
})
export class HeroSectionActions {
  /** Extra classes. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string

  /**
   * The current class map.
   * @returns The UIClassMap.
   */
  cm(): UIClassMap {
    return getClassMap()
  }

  /**
   * Computes the actions row's class list.
   * @returns The class string.
   */
  classes(): string {
    return this.cm().cn(
      this.cm().flex({ align: 'center', gap: 'sm', wrap: 'wrap' }),
      this.className,
    )
  }
}

/** Media column wrapper for composing a {@link HeroSection}. */
@Component({
  selector: 'div[mol-hero-section-media]',
  standalone: true,
  inputs: ['className', 'dataMolId'],
  host: {
    '[class]': 'classes()',
    '[attr.data-mol-id]': 'dataMolId ?? null',
  },
  template: `<ng-content></ng-content>`,
})
export class HeroSectionMedia {
  /** Extra classes. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string

  /**
   * The current class map.
   * @returns The UIClassMap.
   */
  cm(): UIClassMap {
    return getClassMap()
  }

  /**
   * Computes the media column's class list.
   * @returns The class string.
   */
  classes(): string {
    return this.cm().cn(this.cm().shrink0, this.className)
  }
}

/**
 * HeroSection component.
 *
 * Dashboard / landing hero: text column on the left, optional media on the
 * right. The host IS the outer `<section>` (`section[mol-hero-section]`),
 * matching React's root exactly. Alignment defaults to `start` for
 * dashboards; use `align="center"` for marketing-style landing heroes.
 *
 * Node props are projected content: `eyebrow` is `[slot=eyebrow]`, `title`
 * `[slot=title]`, `description` `[slot=description]`, `primaryAction`
 * `[slot=primaryAction]`, `secondaryAction` `[slot=secondaryAction]` and
 * `media` `[slot=media]`. React omits the eyebrow, the description paragraph,
 * the action row and the media column when their node is absent, and swaps
 * the root's horizontal justification when media is present — so those
 * wrappers are removed while their projection is empty, restored in place
 * when content is projected again, and the root class follows the media
 * column's presence.
 */
@Component({
  selector: 'section[mol-hero-section]',
  standalone: true,
  hostDirectives: [MolPlacement],
  inputs: ['align', 'children', 'className', 'dataMolId'],
  host: {
    '[attr.data-mol-id]': 'dataMolId ?? null',
  },
  // prettier-ignore
  template: `<div #textColEl [class]="textColumnClasses()"><div #eyebrowEl [class]="eyebrowClasses()"><ng-content select="[slot=eyebrow]"></ng-content></div><h1 #titleEl [class]="titleClasses()"><ng-content select="[slot=title]"></ng-content></h1><p #descriptionEl [class]="descriptionClasses()"><ng-content select="[slot=description]"></ng-content></p><div #actionsEl [class]="actionsClasses()"><ng-content select="[slot=primaryAction]"></ng-content><ng-content select="[slot=secondaryAction]"></ng-content></div></div><div #mediaEl [class]="mediaClasses()"><ng-content select="[slot=media]"></ng-content></div><ng-content></ng-content>`,
})
export class HeroSection {
  /** The host element: the root `<section>` React renders. */
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef)

  /** Horizontal alignment — defaults to `'start'` at read time. */
  align?: 'start' | 'center'
  /** Composable children are projected; input accepted for prop parity. */
  children?: unknown
  /** Extra classes. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string

  /** The legacy text column wrapper (detached when composing purely with children). */
  @ViewChild('textColEl') textColEl?: ElementRef<HTMLElement>
  /** The eyebrow line (React renders it only while an eyebrow exists). */
  @ViewChild('eyebrowEl') eyebrowEl?: ElementRef<HTMLElement>
  /** The headline element. */
  @ViewChild('titleEl') titleEl?: ElementRef<HTMLElement>
  /** The description paragraph (React renders it only while a description exists). */
  @ViewChild('descriptionEl') descriptionEl?: ElementRef<HTMLElement>
  /** The action row (React renders it only while an action exists). */
  @ViewChild('actionsEl') actionsEl?: ElementRef<HTMLElement>
  /** The media column (React renders it only while media exists). */
  @ViewChild('mediaEl') mediaEl?: ElementRef<HTMLElement>

  /** Whether the media column carries content (drives the root's justification). */
  private readonly media = signal(false)

  constructor() {
    usePlacement((hasContent) => this.sync(hasContent))
  }

  /**
   * The current class map.
   * @returns The UIClassMap.
   */
  cm(): UIClassMap {
    return getClassMap()
  }

  /**
   * The root class: the flex row (justified `between` while a media column
   * exists, else `start`), vertical padding, and `className`.
   * @returns The class string.
   */
  classes(): string {
    return this.cm().cn(
      this.cm().flex({
        align: 'center',
        justify: this.mediaPresent() ? 'between' : 'start',
        gap: 'lg',
        wrap: 'wrap',
      }),
      this.cm().sp('py', 10),
      this.className,
    )
  }

  /**
   * The text column's class (`cm.stack(4)` + `cm.flex1`, centered when `align="center"`).
   * @returns The class string.
   */
  textColumnClasses(): string {
    return this.cm().cn(
      this.cm().stack(4),
      this.cm().flex1,
      this.align === 'center' ? this.cm().textCenter : undefined,
    )
  }

  /**
   * The eyebrow line's class (`cm.textSize('sm')` + `cm.fontWeight('semibold')`).
   * @returns The class string.
   */
  eyebrowClasses(): string {
    return this.cm().cn(this.cm().textSize('sm'), this.cm().fontWeight('semibold'))
  }

  /**
   * The headline's class (`cm.textSize('4xl')` + `cm.fontWeight('bold')`).
   * @returns The class string.
   */
  titleClasses(): string {
    return this.cm().cn(this.cm().textSize('4xl'), this.cm().fontWeight('bold'))
  }

  /**
   * The description paragraph's class (`cm.textSize('lg')` + `cm.maxW('2xl')`).
   * @returns The class string.
   */
  descriptionClasses(): string {
    return this.cm().cn(this.cm().textSize('lg'), this.cm().maxW('2xl'))
  }

  /**
   * The action row's class (`cm.flex({ align: 'center', gap: 'sm', wrap: 'wrap' })`).
   * @returns The class string.
   */
  actionsClasses(): string {
    return this.cm().flex({ align: 'center', gap: 'sm', wrap: 'wrap' })
  }

  /**
   * The media column's class (`cm.shrink0`), through `cn()` so a token that is
   * a function in the bonded map resolves to its string.
   * @returns The class string.
   */
  mediaClasses(): string {
    return this.cm().cn(this.cm().shrink0)
  }

  /**
   * Whether a media column is present, as React's `media ? … : …` sees it.
   * @returns True while media content exists.
   */
  mediaPresent(): boolean {
    return this.media()
  }

  /**
   * Withholds the optional regions React omits, restores the ones with content,
   * and writes the root class: its justification follows the media column,
   * which only the projected DOM can tell us, so it is set here instead of by
   * a binding (a binding would read a value that changes within the same check).
   *
   * @param hasContent - Reads whether a slot has content.
   */
  private sync(hasContent: SlotReader): void {
    const textCol = this.textColEl?.nativeElement
    const eyebrow = this.eyebrowEl?.nativeElement
    const title = this.titleEl?.nativeElement
    const description = this.descriptionEl?.nativeElement
    const actions = this.actionsEl?.nativeElement
    const media = this.mediaEl?.nativeElement

    const hasEyebrow = hasContent(eyebrow)
    const hasTitle = hasContent(title)
    const hasDescription = hasContent(description)
    const hasActions = hasContent(actions)
    const mediaPresent = hasContent(media)
    const hasLegacy = hasEyebrow || hasTitle || hasDescription || hasActions || mediaPresent

    const host = this.host.nativeElement
    const hasDefaultChildren = Array.from(host.childNodes).some((node) => {
      if (
        node === textCol ||
        heldElement(node) === textCol ||
        node === media ||
        heldElement(node) === media
      ) {
        return false
      }
      if (node.nodeType === Node.COMMENT_NODE) return false
      if (node.nodeType === Node.TEXT_NODE) return (node.textContent ?? '').length > 0
      return true
    })
    const showLegacy = hasLegacy || !hasDefaultChildren

    setElementPresent(textCol, showLegacy)
    setElementPresent(eyebrow, showLegacy && hasEyebrow)
    setElementPresent(description, showLegacy && hasDescription)
    setElementPresent(actions, showLegacy && hasActions)
    this.media.set(showLegacy && mediaPresent)
    setElementPresent(media, showLegacy && mediaPresent)
    this.host.nativeElement.setAttribute('class', this.classes())
  }
}
