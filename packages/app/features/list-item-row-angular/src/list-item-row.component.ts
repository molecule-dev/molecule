/**
 * ListItemRow component (React parity).
 *
 * @module
 */

import { Component, type ElementRef, ViewChild } from '@angular/core'

import {
  MolPlacement,
  setElementPresent,
  type SlotReader,
  usePlacement,
} from '@molecule/app-angular'
import type { UIClassMap } from '@molecule/app-ui'
import { getClassMap } from '@molecule/app-ui'
import { OptimisticToggleButton } from '@molecule/app-ui-angular'

import type { ListItemRowClassNames, ListItemRowProps } from './types.js'

/**
 * ListItemRow component.
 *
 * Generic "thumbnail + text + actions" row — used everywhere: navigation
 * lists, mobile menus, inbox-style threads, search results, picker dialogs,
 * bookmark lists, etc. The host IS the root `<div>` (`div[mol-list-item-row]`),
 * matching React's root exactly; the disabled row's dimmed opacity is applied
 * inline through a host style binding (the CSSOM, as react-dom does).
 *
 * The row's open action lives on a native open button — an empty, transparent
 * `<button type="button">` stretched over the whole row
 * (`data-mol-id="list-item-row-open"`, `aria-labelledby` the title), the way
 * React renders it while the row has an `onClick`; Enter / Space on it run the
 * same handler mouse clicks run. An `@if` in the template puts it in the DOM
 * only while the row has an `onClick` (React renders no button at all
 * otherwise), and the actions wrapper sits above it and keeps its own clicks.
 * The projected body renders directly in the host, so the wrappers never move.
 *
 * The node props are projected slots: `title` renders inside the title line,
 * `subtitle` inside its line, `metadata` inside its line, `leading` inside the
 * leading `<div>` and `actions` inside the right-side `<div>`. String inputs
 * render as text instead — React's truthiness branch applies: an empty string
 * renders nothing. The conditionally-rendered wrappers are taken out of the DOM
 * when React renders nothing ({@link setElementPresent}) in
 * {@link ListItemRow.reconcile}.
 */
@Component({
  selector: 'div[mol-list-item-row]',
  standalone: true,
  hostDirectives: [MolPlacement],
  imports: [OptimisticToggleButton],
  inputs: [
    'title',
    'subtitle',
    'metadata',
    'leading',
    'actions',
    'toggle',
    'onClick',
    'href',
    'selected',
    'disabled',
    'density',
    'className',
    'classNames',
  ],
  host: {
    '[class]': 'classes()',
    '[attr.aria-current]': 'this.selected ? "true" : null',
    '[attr.aria-disabled]': 'this.disabled ?? null',
    '[style.opacity]': 'this.disabled ? 0.5 : null',
  },
  template: `@if (isLink()) {
      <a
        [attr.href]="href"
        [attr.aria-labelledby]="nameId"
        data-mol-id="list-item-row-open"
        (click)="handleLinkClick()"
        [class]="openLinkClasses()"
      ></a>
    } @else if (onClick) {
      <button
        type="button"
        [attr.aria-labelledby]="nameId"
        [attr.disabled]="disabled ? '' : null"
        data-mol-id="list-item-row-open"
        (click)="handleClick()"
        [class]="openButtonClasses()"
        style="background: transparent; border: medium; padding: 0px"
      ></button>
    }
    <div #leadingWrap [class]="leadingClass()">
      @if (leadingText()) {
        {{ leadingText() }}
      }
      <ng-content select="[slot=leading]"></ng-content>
    </div>
    <div [class]="stackClass()">
      <div [attr.id]="hasOpenAction() ? nameId : null" [class]="titleClass()">
        @if (titleText()) {
          {{ titleText() }}
        }
        <ng-content select="[slot=title]"></ng-content>
      </div>
      <div #subtitleWrap [class]="subtitleClass()">
        @if (subtitleText()) {
          {{ subtitleText() }}
        }
        <ng-content select="[slot=subtitle]"></ng-content>
      </div>
      <div #metadataWrap [class]="metadataClass()">
        @if (metadataText()) {
          {{ metadataText() }}
        }
        <ng-content select="[slot=metadata]"></ng-content>
      </div>
    </div>
    <div #actionsWrap [class]="actionsClass()">
      @if (toggle) {
        <button
          mol-optimistic-toggle-button
          [value]="toggle.value"
          [commit]="toggle.commit"
          [onError]="toggle.onError"
          [variant]="toggle.variant"
          [color]="toggle.color"
          [size]="toggle.size"
          [fullWidth]="toggle.fullWidth ?? false"
          [disabled]="toggle.disabled ?? false"
          [className]="toggle.className"
          [testId]="toggle.testId"
        >
          <span slot="activeLabel">{{ toggle.activeLabel }}</span>
          <span slot="inactiveLabel">{{ toggle.inactiveLabel }}</span>
        </button>
      }
      @if (actionsText()) {
        {{ actionsText() }}
      }
      <ng-content select="[slot=actions]"></ng-content>
    </div>`,
})
export class ListItemRow {
  /** Title — first line (string/number renders as text; nodes are `[slot=title]` content). */
  title?: unknown
  /** Optional second line (string/number as text; nodes are `[slot=subtitle]` content). */
  subtitle?: unknown
  /** Optional third line (string/number as text; nodes are `[slot=metadata]` content). */
  metadata?: unknown
  /** Optional leading slot — icon, avatar, thumbnail (`[slot=leading]` content, or text). */
  leading?: unknown
  /** Optional right-side actions (`[slot=actions]` content, or text). */
  actions?: unknown
  /** Loaded boolean action rendered as its own native button, independently of read-only metadata. */
  toggle?: ListItemRowProps['toggle']
  /**
   * Called when the row is activated (React's `onClick`, called bare). The
   * whole row is clickable through a transparent native button over it, named
   * by the title; the inner controls sit above it and keep their own clicks.
   */
  onClick?: () => void
  /** Destination URL. When set and not `disabled`, renders the full-row hit target as an `<a>`. */
  href?: string
  /** When true, sets `aria-current="true"` on the row — no built-in visual highlight. */
  selected?: boolean
  /** When true, renders in a disabled visual state and disables the open button. */
  disabled?: boolean
  /** Dense vs comfortable spacing. Defaults to `'comfortable'` at read time. */
  density?: 'comfortable' | 'compact'
  /** Extra classes. */
  className?: string
  /** Per-slot class name overrides. */
  classNames?: ListItemRowClassNames

  /** Next value of the module-wide instance counter (React `useId()`'s counterpart). */
  private static nextNameId = 0

  /** The title line's id — the open button's `aria-labelledby` (React's `useId`). */
  readonly nameId = `list-item-row-title-${ListItemRow.nextNameId++}`

  /** The leading wrapper (absent when no leading value and the slot is empty). */
  @ViewChild('leadingWrap') leadingWrap?: ElementRef<HTMLElement>
  /** The subtitle line (absent when no subtitle value and the slot is empty). */
  @ViewChild('subtitleWrap') subtitleWrap?: ElementRef<HTMLElement>
  /** The metadata line (absent when no metadata value and the slot is empty). */
  @ViewChild('metadataWrap') metadataWrap?: ElementRef<HTMLElement>
  /** The actions wrapper (absent when no actions value and the slot is empty). */
  @ViewChild('actionsWrap') actionsWrap?: ElementRef<HTMLElement>

  constructor() {
    usePlacement((hasContent) => this.reconcile(hasContent))
  }

  /**
   * The current class map.
   * @returns The UIClassMap.
   */
  cm(): UIClassMap {
    return getClassMap()
  }

  /**
   * Computes the row's class list (`cm.flex({ align: 'center', gap: 'sm' })` +
   * `cm.sp('px', 3)` + `cm.sp('py', padY)` + `className` — plus
   * `cm.position('relative')` while the row has an `onClick`, so the absolute
   * open button anchors to the row like React's).
   * @returns The class string.
   */
  classes(): string {
    return this.cm().cn(
      this.cm().flex({ align: 'center', gap: 'sm' }),
      this.cm().sp('px', 3),
      this.density === 'compact' ? this.cm().sp('py', 2) : this.cm().sp('py', 3),
      this.hasOpenAction() ? this.cm().position('relative') : undefined,
      this.classNames?.root,
      this.className,
    )
  }

  /**
   * Computes the full-row anchor's class (`cm.position('absolute')` +
   * `cm.inset0` + `cm.cursorPointer`).
   * @returns The class string.
   */
  openLinkClasses(): string {
    return this.cm().cn(this.cm().position('absolute'), this.cm().inset0, this.cm().cursorPointer)
  }

  /**
   * Computes the open button's class (`cm.position('absolute')` + `cm.inset0`,
   * plus `cm.cursorPointer` unless the row is disabled — the whole row is the
   * hit area).
   * @returns The class string.
   */
  openButtonClasses(): string {
    return this.cm().cn(
      this.cm().position('absolute'),
      this.cm().inset0,
      this.disabled ? undefined : this.cm().cursorPointer,
    )
  }

  /**
   * Computes the middle stack's class (`cm.flex1` + `cm.stack(0)`).
   * @returns The class string.
   */
  stackClass(): string {
    return this.cm().cn(this.cm().flex1, this.cm().stack(0))
  }

  /**
   * The leading wrapper's class (`cm.shrink0` + `classNames?.leading`).
   * @returns The class string.
   */
  leadingClass(): string {
    return this.cm().cn(this.cm().shrink0, this.classNames?.leading)
  }

  /**
   * The subtitle line's class (`cm.textSize('sm')` + `classNames?.subtitle`).
   * @returns The class string.
   */
  subtitleClass(): string {
    return this.cm().cn(this.cm().textSize('sm'), this.classNames?.subtitle)
  }

  /**
   * The metadata line's class (`cm.textSize('xs')` + `classNames?.metadata`).
   * @returns The class string.
   */
  metadataClass(): string {
    return this.cm().cn(this.cm().textSize('xs'), this.classNames?.metadata)
  }

  /**
   * The actions wrapper's class (`cm.shrink0` + `cm.position('relative')` +
   * `classNames?.actions` — the actions sit above the open button and keep
   * their own clicks).
   * @returns The class string.
   */
  actionsClass(): string {
    return this.cm().cn(this.cm().shrink0, this.cm().position('relative'), this.classNames?.actions)
  }

  /**
   * Computes the title line's class (`cm.textSize('sm')` +
   * `cm.fontWeight('semibold')` + `classNames?.title`).
   * @returns The class string.
   */
  titleClass(): string {
    return this.cm().cn(
      this.cm().textSize('sm'),
      this.cm().fontWeight('semibold'),
      this.classNames?.title,
    )
  }

  /**
   * Whether the row renders a full-row anchor (`href` is set and not `disabled`).
   * @returns True when the row renders an `<a>`.
   */
  isLink(): boolean {
    return Boolean(this.href && !this.disabled)
  }

  /**
   * Whether the row has an open action: an active `href` link or an `onClick`.
   * @returns True when the row renders an open hit target.
   */
  hasOpenAction(): boolean {
    return this.isLink() || Boolean(this.onClick)
  }

  /**
   * Invokes `onClick` when the full-row anchor is clicked (if supplied).
   */
  handleLinkClick(): void {
    this.onClick?.()
  }

  /**
   * The title input's text (React's `{title}` for a text child: strings and
   * numbers render; a node arrives as `[slot=title]` content instead).
   * @returns The text, or `''` for a node title.
   */
  titleText(): string {
    return typeof this.title === 'string' || typeof this.title === 'number'
      ? String(this.title)
      : ''
  }

  /**
   * The subtitle input's text (React's `{subtitle}` for a text child).
   * @returns The text, or `''` for a node value.
   */
  subtitleText(): string {
    return typeof this.subtitle === 'string' || typeof this.subtitle === 'number'
      ? String(this.subtitle)
      : ''
  }

  /**
   * The metadata input's text (React's `{metadata}` for a text child).
   * @returns The text, or `''` for a node value.
   */
  metadataText(): string {
    return typeof this.metadata === 'string' || typeof this.metadata === 'number'
      ? String(this.metadata)
      : ''
  }

  /**
   * The leading input's text (React's `{leading}` for a text child).
   * @returns The text, or `''` for a node value.
   */
  leadingText(): string {
    return typeof this.leading === 'string' || typeof this.leading === 'number'
      ? String(this.leading)
      : ''
  }

  /**
   * The actions input's text (React's `{actions}` for a text child).
   * @returns The text, or `''` for a node value.
   */
  actionsText(): string {
    return typeof this.actions === 'string' || typeof this.actions === 'number'
      ? String(this.actions)
      : ''
  }

  /**
   * Runs the row's open action, the way React forwards the open button's
   * click (bare, no event). A disabled row never calls it: the button carries
   * `disabled`, so browsers raise no click from it, and the guard holds for a
   * synthetic one.
   */
  handleClick(): void {
    if (this.disabled) return
    this.onClick?.()
  }

  /**
   * Applies React's conditions: the leading, subtitle, metadata and actions
   * wrappers render only when their input holds text or their slot holds
   * projected content.
   *
   * @param hasContent - Reads whether a slot has content.
   */
  private reconcile(hasContent: SlotReader): void {
    const leading = this.leadingWrap?.nativeElement
    const subtitle = this.subtitleWrap?.nativeElement
    const metadata = this.metadataWrap?.nativeElement
    const actions = this.actionsWrap?.nativeElement
    setElementPresent(leading, this.leadingText() !== '' || hasContent(leading))
    setElementPresent(subtitle, this.subtitleText() !== '' || hasContent(subtitle))
    setElementPresent(metadata, this.metadataText() !== '' || hasContent(metadata))
    setElementPresent(
      actions,
      this.actionsText() !== '' || hasContent(actions) || Boolean(this.toggle),
    )
  }
}
