/**
 * AuthPageLayout and AuthFormField components (React parity).
 *
 * @module
 */

import { Component } from '@angular/core'

import { getClassMap, type UIClassMap } from '@molecule/app-ui'

/** Props for {@link AuthPageLayout}. */
export interface AuthPageLayoutProps {
  /**
   * Optional page heading (`<h1>`). Rendered screen-reader-only (`cm.srOnly`)
   * by default so auth forms stay clean and minimal without a redundant title
   * above the fields; set {@link showHeading} to `true` to display it visually.
   */
  heading?: string
  /** Display {@link heading} visually instead of screen-reader-only. Defaults to `false`. */
  showHeading?: boolean
  /** Optional subtitle rendered below the heading. */
  subheading?: string
  /** Extra classes applied to the outer centered section. */
  className?: string
  /** Extra classes applied to the inner form wrapper. */
  wrapperClassName?: string
  /** Optional `data-mol-id` attribute on the outer section. */
  dataMolId?: string
  /** Form and supporting auth content projected via `<ng-content>`. */
  children?: unknown
}

/**
 * Standard Molecule centered auth page layout: `cm.authPageBody` wrapping
 * `cm.authFormWrapper` with a narrow-viewport width guard (`min(330px, 100%)`),
 * optional heading/subheading, and composable `<ng-content>`.
 */
@Component({
  selector: 'section[mol-auth-page-layout]',
  standalone: true,
  inputs: ['heading', 'showHeading', 'subheading', 'className', 'wrapperClassName', 'dataMolId'],
  host: {
    '[class]': 'sectionClasses()',
    '[attr.data-mol-id]': 'dataMolId ?? null',
  },
  template: `<div [class]="wrapperClasses()">
    @if (heading) {
      <h1 [class]="headingClasses()">{{ heading }}</h1>
    }
    @if (subheading) {
      <p [class]="subheadingClasses()">{{ subheading }}</p>
    }
    <ng-content></ng-content>
  </div>`,
})
export class AuthPageLayout {
  /** Optional page heading (`<h1>`). */
  heading?: string
  /** Display `heading` visually instead of screen-reader-only. Defaults to `false`. */
  showHeading?: boolean = false
  /** Optional subtitle rendered below the heading. */
  subheading?: string
  /** Extra classes applied to the outer centered section. */
  className?: string
  /** Extra classes applied to the inner form wrapper. */
  wrapperClassName?: string
  /** Optional `data-mol-id` attribute on the outer section. */
  dataMolId?: string

  /**
   * The current class map.
   * @returns The UIClassMap.
   */
  cm(): UIClassMap {
    return getClassMap()
  }

  /**
   * Computes the outer section class list.
   * @returns The class string.
   */
  sectionClasses(): string {
    const cm = this.cm()
    return cm.cn(cm.authPageBody, this.className)
  }

  /**
   * Computes the inner wrapper class list.
   * @returns The class string.
   */
  wrapperClasses(): string {
    const cm = this.cm()
    return cm.cn(cm.authFormWrapper, this.wrapperClassName)
  }

  /**
   * Computes the `<h1>` class list (`cm.srOnly` unless `showHeading` is true).
   * @returns The class string.
   */
  headingClasses(): string {
    const cm = this.cm()
    return this.showHeading ? cm.cn(cm.pageHeaderTitle, cm.authField) : cm.cn(cm.srOnly)
  }

  /**
   * Computes the subtitle class list.
   * @returns The class string.
   */
  subheadingClasses(): string {
    const cm = this.cm()
    return cm.cn(cm.textMuted, cm.authField)
  }
}

/** Props for {@link AuthFormField}. */
export interface AuthFormFieldProps {
  /** Extra classes merged onto the field spacing wrapper (`cm.authField`). */
  className?: string
  /** Field input and optional helper text projected via `<ng-content>`. */
  children?: unknown
}

/**
 * Composable field wrapper matching the spacing rhythm of Molecule's auth forms
 * (`cm.authField`). Use it when projecting extra `<span mol-floating-input>`,
 * `<div mol-select>`, or challenge controls into `<div mol-login-form>`,
 * `<div mol-signup-form>`, `<div mol-forgot-password-form>`, or
 * `<div mol-reset-password-form>`.
 */
@Component({
  selector: 'div[mol-auth-form-field]',
  standalone: true,
  inputs: ['className'],
  host: {
    '[class]': 'classes()',
  },
  template: `<ng-content></ng-content>`,
})
export class AuthFormField {
  /** Extra classes merged onto `cm.authField`. */
  className?: string

  /**
   * Computes the field wrapper class list.
   * @returns The class string.
   */
  classes(): string {
    const cm = getClassMap()
    return cm.cn(cm.authField, this.className)
  }
}
