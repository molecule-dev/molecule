/**
 * LeaderboardRow component (React parity).
 *
 * @module
 */

import { NgTemplateOutlet } from '@angular/common'
import { Component, ElementRef, type TemplateRef, ViewChild } from '@angular/core'

import {
  MolPlacement,
  placeContentBefore,
  setElementPresent,
  usePlacement,
} from '@molecule/app-angular'
import type { UIClassMap } from '@molecule/app-ui'
import { getClassMap } from '@molecule/app-ui'
import { asTemplate, Avatar } from '@molecule/app-ui-angular'

/** The medal emoji rendered in place of the rank for the top three. */
const MEDAL: Record<number, string> = { 1: '🥇', 2: '🥈', 3: '🥉' }

/**
 * The text React renders for a node-valued prop: a string or number as text,
 * and nothing for a node (which renders through a template outlet instead).
 *
 * @param value - The prop value.
 * @returns The text, or the empty string.
 */
const textOf = (value: unknown): string => {
  if (typeof value === 'string') return value
  if (typeof value === 'number') return String(value)
  return ''
}

/** The rank cell region of a leaderboard row. */
@Component({
  selector: 'span[mol-leaderboard-row-rank]',
  standalone: true,
  inputs: ['className', 'dataMolId'],
  host: {
    '[class]': 'classes()',
    '[attr.data-mol-id]': 'dataMolId ?? null',
    '[style.min-width]': "'32px'",
  },
  template: '<ng-content></ng-content>',
})
export class LeaderboardRowRank {
  /** Extra classes on the region. */
  className?: string
  /** Identifier for the region element. */
  dataMolId?: string
  /**
   * Merges the rank styles with the caller's classes.
   * @returns The region classes.
   */
  classes(): string {
    const cm = getClassMap()
    return cm.cn(cm.shrink0, cm.fontWeight('bold'), cm.textCenter, this.className)
  }
}

/** The flexible body column for a leaderboard player's name and subtitle. */
@Component({
  selector: 'div[mol-leaderboard-row-body]',
  standalone: true,
  inputs: ['className', 'dataMolId'],
  host: { '[class]': 'classes()', '[attr.data-mol-id]': 'dataMolId ?? null' },
  template: '<ng-content></ng-content>',
})
export class LeaderboardRowBody {
  /** Extra classes on the region. */
  className?: string
  /** Identifier for the region element. */
  dataMolId?: string
  /**
   * Merges the body styles with the caller's classes.
   * @returns The region classes.
   */
  classes(): string {
    const cm = getClassMap()
    return cm.cn(cm.flex1, cm.stack(0 as const), this.className)
  }
}

/** The display name region of a leaderboard row. */
@Component({
  selector: 'span[mol-leaderboard-row-name]',
  standalone: true,
  inputs: ['className', 'dataMolId'],
  host: { '[class]': 'classes()', '[attr.data-mol-id]': 'dataMolId ?? null' },
  template: '<ng-content></ng-content>',
})
export class LeaderboardRowName {
  /** Extra classes on the region. */
  className?: string
  /** Identifier for the region element. */
  dataMolId?: string
  /**
   * Merges the name styles with the caller's classes.
   * @returns The region classes.
   */
  classes(): string {
    const cm = getClassMap()
    return cm.cn(cm.textSize('sm'), cm.fontWeight('semibold'), this.className)
  }
}

/** The secondary subtitle region of a leaderboard row. */
@Component({
  selector: 'span[mol-leaderboard-row-subtitle]',
  standalone: true,
  inputs: ['className', 'dataMolId'],
  host: { '[class]': 'classes()', '[attr.data-mol-id]': 'dataMolId ?? null' },
  template: '<ng-content></ng-content>',
})
export class LeaderboardRowSubtitle {
  /** Extra classes on the region. */
  className?: string
  /** Identifier for the region element. */
  dataMolId?: string
  /**
   * Merges the subtitle styles with the caller's classes.
   * @returns The region classes.
   */
  classes(): string {
    const cm = getClassMap()
    return cm.cn(cm.textSize('xs'), this.className)
  }
}

/** The score region of a leaderboard row. */
@Component({
  selector: 'span[mol-leaderboard-row-score]',
  standalone: true,
  inputs: ['className', 'dataMolId'],
  host: { '[class]': 'classes()', '[attr.data-mol-id]': 'dataMolId ?? null' },
  template: '<ng-content></ng-content>',
})
export class LeaderboardRowScore {
  /** Extra classes on the region. */
  className?: string
  /** Identifier for the region element. */
  dataMolId?: string
  /**
   * Merges the score styles with the caller's classes.
   * @returns The region classes.
   */
  classes(): string {
    const cm = getClassMap()
    return cm.cn(cm.textSize('sm'), cm.fontWeight('bold'), this.className)
  }
}

/**
 * LeaderboardRow component.
 *
 * Leaderboard row — rank + avatar + name + score + optional rank-delta
 * arrow. Top 3 ranks render a medal in place of the numeric rank. The host IS
 * the row's root `<div>` (`div[mol-leaderboard-row]`), matching React's root
 * exactly. With `onClick` the row is promoted to a real button in the a11y
 * tree — `role="button"`, `tabindex="0"`, the pointer cursor — and Enter /
 * Space activate it (the click handler runs with no event), matching native
 * button keyboard semantics. When `name` is not a plain string the Avatar alt
 * falls back to hardcoded 'Player'. Same props, same DOM as
 * `@molecule/app-leaderboard-row-react`'s `LeaderboardRow`. Node-valued
 * `name`, `score` and `subtitle` content is projected (`[slot=<name>]`); a
 * string or number input renders as text. The optional subtitle span stays in
 * the template, so its `<ng-content>` always captures, and leaves the page
 * while it has nothing to render, as React's `subtitle && …` renders no span.
 */
@Component({
  selector: 'div[mol-leaderboard-row]',
  standalone: true,
  imports: [Avatar, NgTemplateOutlet],
  hostDirectives: [MolPlacement],
  inputs: [
    'children',
    'rank',
    'name',
    'avatarSrc',
    'score',
    'rankDelta',
    'subtitle',
    'isMe',
    'onClick',
    'className',
  ],
  host: {
    '[class]': 'classes()',
    '[style.borderRadius]': "isMe ? '8px' : ''",
    '[attr.role]': 'role()',
    '[attr.tabindex]': 'tabindex()',
    '(click)': 'rowClick($event)',
    '(keydown)': 'handleKeyDown($event)',
  },
  // prettier-ignore
  template: `@if (rank !== undefined) {<span [class]="rankClass()" style="min-width: 32px">{{ rankText() }}</span>}<div #avatar mol-avatar [src]="avatarSrc" [alt]="displayName()" [name]="displayName()" [size]="'sm'"></div><div #nameColumnEl [class]="nameColumnClass()"><span #nameEl [class]="nameClass()">@if (hasName) {<ng-container>{{ name }}</ng-container>}<ng-content select="[slot=name]" /></span><span #subtitleEl [class]="subtitleClass()">@if (hasSubtitle) {<ng-container>{{ subtitle }}</ng-container>}<ng-content select="[slot=subtitle]" /></span></div>@if (hasDelta) {<span [class]="deltaClass()">{{ deltaArrow() + ' ' + deltaText() }}</span>}<span #scoreEl [class]="scoreClass()">@if (hasScore) {<ng-container>{{ score }}</ng-container>}<ng-content select="[slot=score]" /></span><span #defaultContent><ng-content></ng-content>@if (childrenTemplate(); as tpl) {<ng-container [ngTemplateOutlet]="tpl" />}{{ childrenText() }}</span>`,
})
export class LeaderboardRow {
  /** Content supplied as an input or projected inside the row. */
  children?: unknown
  /** 1-based rank. */
  rank?: number
  /** Display name: text, or `[slot=name]` content. */
  name?: unknown
  /** Optional avatar URL. */
  avatarSrc?: string
  /** Score / metric: text, or `[slot=score]` content. */
  score?: unknown
  /** Optional change indicator (positive = climbed). */
  rankDelta?: number
  /** Optional secondary line: text, or `[slot=subtitle]` content. */
  subtitle?: unknown
  /** Whether this row represents the current user (highlighted). */
  isMe?: boolean
  /** Click handler, called with the native click event; also runs, with no event, on Enter / Space. */
  onClick?: (event?: MouseEvent) => void
  /** Extra classes. */
  className?: string

  @ViewChild('avatar', { read: ElementRef }) private avatar?: ElementRef<HTMLElement>
  @ViewChild('nameColumnEl', { static: true }) private nameColumnEl?: ElementRef<HTMLDivElement>
  @ViewChild('nameEl', { static: true }) private nameEl?: ElementRef<HTMLSpanElement>
  /** The optional subtitle span (always in the template; detached while empty). */
  @ViewChild('subtitleEl', { static: true }) private subtitleEl?: ElementRef<HTMLSpanElement>
  @ViewChild('scoreEl', { static: true }) private scoreEl?: ElementRef<HTMLSpanElement>
  @ViewChild('defaultContent', { static: true })
  private defaultContent?: ElementRef<HTMLSpanElement>

  /**
   * Keeps legacy regions and projected default children synchronized with
   * React's rendering rules on every change-detection pass.
   */
  constructor() {
    usePlacement((hasContent) => {
      const content = this.defaultContent?.nativeElement
      const composed = hasContent(content)
      const hasNameContent = this.hasName || hasContent(this.nameEl?.nativeElement)
      const hasSubtitleContent = this.hasSubtitle || hasContent(this.subtitleEl?.nativeElement)
      const hasScoreContent = this.hasScore || hasContent(this.scoreEl?.nativeElement)
      const showAvatar = !composed || hasNameContent || this.avatarSrc !== undefined
      const showNameColumn = !composed || hasNameContent || hasSubtitleContent
      const showScore = !composed || hasScoreContent
      setElementPresent(this.avatar?.nativeElement, showAvatar)
      setElementPresent(this.nameColumnEl?.nativeElement, showNameColumn)
      setElementPresent(this.subtitleEl?.nativeElement, hasSubtitleContent)
      setElementPresent(this.scoreEl?.nativeElement, showScore)
      setElementPresent(content, false)
      placeContentBefore(content, content)
    })
  }

  /**
   * Reads children passed as text.
   * @returns The plain-text children input.
   */
  childrenText(): string {
    return textOf(this.children)
  }

  /**
   * Reads children passed as a template.
   * @returns The template supplied as children, when present.
   */
  childrenTemplate(): TemplateRef<unknown> | null {
    return asTemplate(this.children)
  }

  /**
   * Whether the row is interactive (`onClick` supplied): React renders the
   * button role, tab stop and pointer cursor only then.
   * @returns True when clickable.
   */
  interactive(): boolean {
    return typeof this.onClick === 'function'
  }

  /**
   * The host element's `role` (a button only when clickable).
   * @returns `'button'` or null for no attribute.
   */
  role(): string | null {
    return this.interactive() ? 'button' : null
  }

  /**
   * The host element's tab stop (only when clickable).
   * @returns 0 or null for no attribute.
   */
  tabindex(): number | null {
    return this.interactive() ? 0 : null
  }

  /**
   * Forwards a native click on the row to the `onClick` input (React calls
   * the handler with the event).
   * @param event - The native click event.
   */
  rowClick(event: MouseEvent): void {
    this.onClick?.(event)
  }

  /**
   * Activates the row on Enter / Space (React's `handleKeyDown`):
   * preventDefault, then the click handler with no event.
   * @param event - The keydown.
   */
  handleKeyDown(event: KeyboardEvent): void {
    const onClick = this.onClick
    if (!onClick) return
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault()
      onClick()
    }
  }

  /**
   * The current class map.
   * @returns The UIClassMap.
   */
  cm(): UIClassMap {
    return getClassMap()
  }

  /**
   * Computes the row's root class list, with the pointer cursor only when an
   * `onClick` handler is set (React's conditional `cm.cursorPointer`).
   * @returns The class string.
   */
  classes(): string {
    return this.cm().cn(
      this.cm().flex({ align: 'center', gap: 'sm' }),
      this.cm().sp('px', 3),
      this.cm().sp('py', 2),
      this.onClick ? this.cm().cursorPointer : undefined,
      this.isMe ? this.cm().bgTone('info', { subtle: true }) : undefined,
      this.className,
    )
  }

  /**
   * The rank cell's class.
   * @returns The class string.
   */
  rankClass(): string {
    return this.cm().cn(this.cm().shrink0, this.cm().fontWeight('bold'), this.cm().textCenter)
  }

  /**
   * The rank cell's text: a medal for the top three, `#n` otherwise (React's
   * `MEDAL[rank] ?? '#' + rank`).
   * @returns The rank display.
   */
  rankText(): string {
    return MEDAL[this.rank as number] ?? `#${this.rank}`
  }

  /**
   * The Avatar's alt/name (React's `typeof name === 'string' ? name :
   * 'Player'`).
   * @returns The display name.
   */
  displayName(): string {
    return typeof this.name === 'string' ? this.name : 'Player'
  }

  /**
   * The name column's class.
   * @returns The class string.
   */
  nameColumnClass(): string {
    return this.cm().cn(this.cm().flex1, this.cm().stack(0 as const))
  }

  /**
   * The name span's class.
   * @returns The class string.
   */
  nameClass(): string {
    return this.cm().cn(this.cm().textSize('sm'), this.cm().fontWeight('semibold'))
  }

  /**
   * The subtitle span's class.
   * @returns The class string.
   */
  subtitleClass(): string {
    return this.cm().textSize('xs')
  }

  /**
   * Whether a text name input is present (a projected name is not).
   * @returns True when the name renders as text.
   */
  get hasName(): boolean {
    return this.name !== undefined && this.name !== null && this.name !== ''
  }

  /**
   * Whether a text score input is present (a projected score is not).
   * @returns True when the score renders as text.
   */
  get hasScore(): boolean {
    return this.score !== undefined && this.score !== null && this.score !== ''
  }

  /**
   * Whether the subtitle renders as text: React's `subtitle && …` truthiness.
   * @returns True when the subtitle text shows.
   */
  get hasSubtitle(): boolean {
    return this.subtitle !== undefined && this.subtitle !== null && this.subtitle !== ''
  }

  /**
   * Whether a delta indicator renders: React's `rankDelta !== undefined &&
   * rankDelta !== 0` (a zero delta renders nothing).
   * @returns True when the ▲/▼ chip shows.
   */
  get hasDelta(): boolean {
    return this.rankDelta !== undefined && this.rankDelta !== 0
  }

  /**
   * The delta chip's class: the text size and weight, plus the semantic tone
   * (React's `cm.textTone(rankDelta > 0 ? 'success' : 'error')`).
   * @returns The class string.
   */
  deltaClass(): string {
    return this.cm().cn(
      this.cm().textSize('xs'),
      this.cm().fontWeight('semibold'),
      this.cm().textTone((this.rankDelta as number) > 0 ? 'success' : 'error'),
    )
  }

  /**
   * The delta's arrow (React's `rankDelta > 0 ? '▲' : '▼'`).
   * @returns The arrow character.
   */
  deltaArrow(): string {
    return (this.rankDelta as number) > 0 ? '▲' : '▼'
  }

  /**
   * The delta's magnitude (React's `Math.abs(rankDelta)`).
   * @returns The number of ranks climbed or dropped.
   */
  deltaText(): number {
    return Math.abs(this.rankDelta as number)
  }

  /**
   * The score span's class.
   * @returns The class string.
   */
  scoreClass(): string {
    return this.cm().cn(this.cm().textSize('sm'), this.cm().fontWeight('bold'))
  }
}
