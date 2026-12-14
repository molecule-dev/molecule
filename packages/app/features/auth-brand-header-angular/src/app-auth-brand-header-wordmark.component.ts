/**
 * AuthBrandHeaderWordmark component (React parity).
 *
 * @module
 */

import { NgTemplateOutlet } from '@angular/common'
import { Component, ElementRef, inject } from '@angular/core'

import {
  MolPlacement,
  placeContentBefore,
  setElementPresent,
  usePlacement,
} from '@molecule/app-angular'
import type { UIClassMap } from '@molecule/app-ui'
import { getClassMap } from '@molecule/app-ui'

/**
 * The wordmark element (defaults to `<h1>`).
 *
 * Renders the chosen tag (`h1` / `h2` / `p` / `span`) in the host's place and
 * detaches the host so the DOM root matches React's exact element; the content
 * is projected.
 */
@Component({
  selector:
    'mol-auth-brand-header-wordmark, h1[mol-auth-brand-header-wordmark], h2[mol-auth-brand-header-wordmark], p[mol-auth-brand-header-wordmark], span[mol-auth-brand-header-wordmark]',
  standalone: true,
  hostDirectives: [MolPlacement],
  imports: [NgTemplateOutlet],
  inputs: ['as', 'color', 'className'],
  // prettier-ignore
  template: `<ng-template #body><ng-content></ng-content></ng-template>@switch (tag()) {@case ('h2') {<h2 [class]="classes()" [style.color]="color || null"><ng-container [ngTemplateOutlet]="body" /></h2>}@case ('p') {<p [class]="classes()" [style.color]="color || null"><ng-container [ngTemplateOutlet]="body" /></p>}@case ('span') {<span [class]="classes()" [style.color]="color || null"><ng-container [ngTemplateOutlet]="body" /></span>}@default {<h1 [class]="classes()" [style.color]="color || null"><ng-container [ngTemplateOutlet]="body" /></h1>}}`,
})
export class AuthBrandHeaderWordmark {
  /** HTML element to render for the wordmark. Defaults to `'h1'`. */
  as?: 'h1' | 'h2' | 'p' | 'span'
  /** Inline color for the wordmark element. */
  color?: string
  /** Extra classes appended to the default wordmark chrome. */
  className?: string

  private readonly host: ElementRef<HTMLElement> = inject(ElementRef)

  constructor() {
    usePlacement(() => {
      placeContentBefore(this.host.nativeElement, this.host.nativeElement)
      setElementPresent(this.host.nativeElement, false)
    })
  }

  /**
   * The resolved semantic tag for the wordmark.
   * @returns The HTML tag name.
   */
  tag(): 'h1' | 'h2' | 'p' | 'span' {
    return this.as ?? 'h1'
  }

  /**
   * The current class map.
   * @returns The UIClassMap.
   */
  cm(): UIClassMap {
    return getClassMap()
  }

  /**
   * The wordmark's class list (`className` appends last so an app override wins).
   * @returns The class string.
   */
  classes(): string {
    const cm = this.cm()
    return cm.cn(cm.textSize('4xl'), cm.authBrandHeaderWordmark, this.className)
  }
}
