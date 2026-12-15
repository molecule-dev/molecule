/**
 * MessageMeta component (React parity).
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

import { hasText, isTemplate, textOf } from './nodes.js'

/**
 * MessageMeta component.
 *
 * Small `[author · timestamp]` row rendered above a message body. The host IS
 * the outer `<div>` (`div[mol-message-meta]`), matching React's root exactly.
 * Each node-valued field is either projected content (`[slot=author]`,
 * `[slot=timestamp]`), an `ng-template` input, or plain text.
 */
@Component({
  selector: 'div[mol-message-meta]',
  standalone: true,
  hostDirectives: [MolPlacement],
  imports: [NgTemplateOutlet],
  inputs: ['children', 'author', 'timestamp', 'className'],
  host: {
    '[class]': 'classes()',
  },
  // prettier-ignore
  template: `<span #authorEl [class]="cm().fontWeight('semibold')">@if (authorTemplate(); as tpl) {<ng-container [ngTemplateOutlet]="tpl" />}@else {{{ textOf(author) }}}<ng-content select="[slot=author]"></ng-content></span><span #timestampEl>@if (timestampTemplate(); as tpl) {<ng-container [ngTemplateOutlet]="tpl" />}@else {{{ textOf(timestamp) }}}<ng-content select="[slot=timestamp]"></ng-content></span><span #defaultContent><ng-content></ng-content>@if (childrenTemplate(); as tpl) {<ng-container [ngTemplateOutlet]="tpl" />}@else if (hasText(children)) {{{ textOf(children) }}}</span>`,
})
export class MessageMeta {
  /** Composable children rendered inside the metadata row. */
  children?: TemplateRef<unknown> | string | null
  /** Author display name: text, an `ng-template`, or projected `[slot=author]` content. */
  author?: TemplateRef<unknown> | string | null
  /** Timestamp display: text, an `ng-template`, or projected `[slot=timestamp]` content. */
  timestamp?: TemplateRef<unknown> | string | null
  /** Extra classes. */
  className?: string

  /** The legacy author span. */
  @ViewChild('authorEl', { static: true }) private authorEl?: ElementRef<HTMLSpanElement>
  /** The legacy timestamp span. */
  @ViewChild('timestampEl', { static: true }) private timestampEl?: ElementRef<HTMLSpanElement>
  /** The projected default children capture wrapper. */
  @ViewChild('defaultContent', { static: true })
  private defaultContent?: ElementRef<HTMLSpanElement>

  constructor() {
    usePlacement((hasContent) => {
      const content = this.defaultContent?.nativeElement
      const composed = hasContent(content)
      const authorEl = this.authorEl?.nativeElement
      const timestampEl = this.timestampEl?.nativeElement
      const hasLegacy =
        this.author !== undefined ||
        this.timestamp !== undefined ||
        (authorEl ? hasContent(authorEl) : false) ||
        (timestampEl ? hasContent(timestampEl) : false)
      const showLegacy = !composed || hasLegacy
      setElementPresent(authorEl, showLegacy)
      setElementPresent(timestampEl, showLegacy)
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
   * The row's class list (React's `cm.cn(cm.flex({…}), cm.textSize('xs'), className)`).
   * @returns The class string.
   */
  classes(): string {
    return this.cm().cn(
      this.cm().flex({ align: 'baseline', gap: 'sm' }),
      this.cm().textSize('xs'),
      this.className,
    )
  }

  /**
   * The author as a template, when the caller passed a node.
   * @returns The template, or null.
   */
  authorTemplate(): TemplateRef<unknown> | null {
    return isTemplate(this.author) ? this.author : null
  }

  /**
   * The timestamp as a template, when the caller passed a node.
   * @returns The template, or null.
   */
  timestampTemplate(): TemplateRef<unknown> | null {
    return isTemplate(this.timestamp) ? this.timestamp : null
  }

  /**
   * The children input as a template, when the caller passed a node.
   * @returns The template, or null.
   */
  childrenTemplate(): TemplateRef<unknown> | null {
    return isTemplate(this.children) ? this.children : null
  }

  /**
   * Whether a field renders plain text.
   * @param value - The field value.
   * @returns True when the value is text.
   */
  hasText(value: unknown): boolean {
    return hasText(value)
  }

  /**
   * The text a field renders (React renders strings and numbers as text).
   * @param value - The field value.
   * @returns The text, or `''` for a template.
   */
  textOf(value: unknown): string {
    return isTemplate(value) ? '' : textOf(value)
  }
}
