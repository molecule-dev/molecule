/**
 * Highlight component (React parity).
 *
 * @module
 */

import { Component, ElementRef, inject } from '@angular/core'

import {
  MolPlacement,
  placeContentBefore,
  setElementPresent,
  usePlacement,
} from '@molecule/app-angular'
import { highlightMatches } from '@molecule/app-client-search'
import type { UIClassMap } from '@molecule/app-ui'
import { getClassMap } from '@molecule/app-ui'

import type { HighlightProps } from './types.js'

/**
 * Highlight component.
 *
 * Text with the matched terms marked: each term is marked where it starts a
 * word, case-insensitively, through the ClassMap's `resultMark`. React's root
 * is a FRAGMENT (the segments, plain text and `<mark>` side by side), so those
 * nodes render in the host's place and the host itself never appears in the
 * page. The text is an attribute of the element — pass `text` and `terms` as
 * inputs, not as content.
 */
@Component({
  selector: 'mol-highlight',
  standalone: true,
  hostDirectives: [MolPlacement],
  inputs: ['text', 'terms', 'as', 'className'],
  // prettier-ignore
  template: `@for (seg of segments(); track $index) {@if (seg.hit) {@if (isSpan()) {<span [class]="markClasses()">{{ seg.text }}</span>} @else {<mark [class]="markClasses()">{{ seg.text }}</mark>}} @else {{{ seg.text }}}}<ng-content></ng-content>`,
})
export class Highlight implements HighlightProps {
  /** The text to show. */
  text = ''
  /** The matched terms to mark (a hit's `terms`). */
  terms: string[] = []
  /** Element tag used for matched segments. Defaults to `'mark'`. */
  as?: 'mark' | 'span'
  /** Extra classes composed onto each matched segment. */
  className?: string

  private readonly host: ElementRef<HTMLElement> = inject(ElementRef)

  constructor() {
    usePlacement(() => {
      // React's root is the fragment of segments; it renders in the host's place.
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
   * Whether matched segments render as `<span>` instead of `<mark>`.
   * @returns True when `as === 'span'`.
   */
  isSpan(): boolean {
    return this.as === 'span'
  }

  /**
   * The matched segment's class list (`cm.resultMark` + `className`).
   * @returns The class string.
   */
  markClasses(): string {
    return this.cm().cn(this.cm().resultMark, this.className)
  }

  /**
   * The plain and matched segments, as React derives them per render.
   * @returns The segments, in order.
   */
  segments(): ReturnType<typeof highlightMatches> {
    return highlightMatches(this.text, this.terms)
  }
}
