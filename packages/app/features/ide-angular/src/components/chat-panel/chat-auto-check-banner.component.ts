/**
 * React's auto-check countdown / running banner in ChatPanel.tsx: the compact
 * strip right above the auto-fix banner shown while deferred post-response
 * verification (lint and typecheck) is counting down or running.
 *
 * React renders the strip only while `autoCheck.status` is `'counting'` or
 * `'running'`, so the host element is present only then (`useHostPresence`).
 *
 * @module
 */

import { Component, inject } from '@angular/core'

import { useHostPresence } from '@molecule/app-angular'
import type { AutoCheckState } from '@molecule/app-ide-panel-logic/panels'
import type { UIClassMap } from '@molecule/app-ui'
import { styleText } from '@molecule/app-ui-angular'

import { Icon } from '../icon.component.js'
import { ChatAutoCheck } from './chat-auto-check.slice.js'
import { ChatInnerState } from './chat-inner-state.js'

/** React's inline style for the auto-check strip while it is shown. */
const ROOT_STYLE = styleText({
  display: 'flex',
  alignItems: 'center',
  flexWrap: 'nowrap',
  gap: 6,
  padding: '6px 12px',
  fontSize: 12,
  minWidth: 0,
  overflow: 'hidden',
  background: 'rgba(59,130,246,0.06)',
})

/** The check-circle icon's inline style. */
const ICON_STYLE = styleText({ flexShrink: 0, color: 'var(--color-primary, #3b82f6)' })

/** The status label's inline style. */
const LABEL_STYLE = styleText({
  flex: '1 1 0%',
  minWidth: 0,
  whiteSpace: 'nowrap',
  overflow: 'hidden',
  textOverflow: 'ellipsis',
  opacity: 0.85,
})

/** Inline style keeping compact banner action buttons on a single line. */
const BUTTON_STYLE = styleText({ flexShrink: 0, whiteSpace: 'nowrap' })

/**
 * Compact banner shown while deferred post-response verification is counting
 * down or running, or nothing while idle.
 */
@Component({
  selector: 'div[mol-chat-auto-check-banner]',
  standalone: true,
  imports: [Icon],
  host: {
    'data-mol-id': 'chat-autocheck-banner',
    '[attr.class]': 'rootClass',
    '[attr.style]': 'rootStyle',
  },
  // prettier-ignore
  template: `@if (!closed()) {<svg mol-icon [name]="'check-circle'" [size]="iconSize" aria-hidden="true" [attr.style]="iconStyle"></svg><span [attr.title]="label(autoCheck())" [attr.style]="labelStyle">{{ label(autoCheck()) }}</span>@if (autoCheck().status === 'counting') {<button type="button" data-mol-id="chat-autocheck-now" (click)="checkNow()" [attr.class]="primaryClass" [attr.style]="buttonStyle">{{ checkNowText() }}</button>@if (autoCheck().paused) {<button type="button" data-mol-id="chat-autocheck-resume" (click)="resume()" [attr.class]="primaryClass" [attr.style]="buttonStyle">{{ resumeText() }}</button>} @else {<button type="button" data-mol-id="chat-autocheck-pause" (click)="pause()" [attr.class]="pauseClass" [attr.style]="buttonStyle">{{ pauseText() }}</button>}}<button type="button" data-mol-id="chat-autocheck-cancel" (click)="cancel()" [attr.class]="cancelClass" [attr.style]="buttonStyle">{{ cancelText() }}</button>}`,
})
export class ChatAutoCheckBanner {
  /** The shared state, read for the env (the ClassMap and the translator). */
  private readonly state = inject(ChatInnerState)

  /** The `chat:auto-check` slice: the countdown state and actions. */
  private readonly autoCheckSlice = inject(ChatAutoCheck)

  /** The bonded ClassMap (styling tokens resolve at render time). */
  private readonly cm: UIClassMap

  /** Current auto-check state machine snapshot. */
  protected readonly autoCheck = this.autoCheckSlice.autoCheck

  /** The strip's ClassMap classes while it is shown. */
  protected readonly rootClass: string

  /** The strip's inline style while it is shown. */
  protected readonly rootStyle: string | null = ROOT_STYLE

  /** The check-circle icon's inline style. */
  protected readonly iconStyle: string | null = ICON_STYLE

  /** The label's inline style. */
  protected readonly labelStyle: string | null = LABEL_STYLE

  /** The compact action buttons' inline style. */
  protected readonly buttonStyle: string | null = BUTTON_STYLE

  /** The check-circle icon's size (React's `size={14}`). */
  protected readonly iconSize = 14

  /** The primary action button classes (Check now and Resume). */
  protected readonly primaryClass: string

  /** The Pause button's ClassMap classes. */
  protected readonly pauseClass: string

  /** The Cancel button's ClassMap classes. */
  protected readonly cancelClass: string

  /** Resolves the ClassMap and static classes once, and keeps the host present only while active. */
  constructor() {
    this.cm = this.state.env.cm
    this.rootClass = this.cm.cn(this.cm.shrink0, this.cm.borderT)
    this.primaryClass = this.cm.cn(
      this.cm.button({ variant: 'solid', color: 'primary', size: 'xs' }),
      this.cm.touchTargetCompact,
    )
    this.pauseClass = this.cm.cn(
      this.cm.button({ variant: 'solid', color: 'warning', size: 'xs' }),
      this.cm.touchTargetCompact,
    )
    this.cancelClass = this.cm.cn(
      this.cm.button({ variant: 'solid', color: 'secondary', size: 'xs' }),
      this.cm.touchTargetCompact,
    )
    useHostPresence(() => !this.closed())
  }

  /**
   * Whether React would render nothing: status is idle.
   *
   * @returns Whether the strip is closed.
   */
  protected closed(): boolean {
    const status = this.autoCheck().status
    return status !== 'counting' && status !== 'running'
  }

  /**
   * The strip's label: running copy, paused copy, or live countdown.
   *
   * @param state - Current auto-check state.
   * @returns The label text.
   */
  protected label(state: AutoCheckState): string {
    void this.state.env.locale()
    if (state.status === 'running') {
      return this.state.env.t('ide.chat.autoCheckRunning', undefined, {
        defaultValue: 'Checking code (lint and typecheck)...',
      })
    }
    if (state.paused) {
      return this.state.env.t('ide.chat.autoCheckPaused', undefined, {
        defaultValue: 'Auto-check paused',
      })
    }
    return this.state.env.t(
      'ide.chat.autoCheckCountdown',
      { seconds: state.remaining ?? 0 },
      { defaultValue: 'Checking code in {{seconds}}s...' },
    )
  }

  /**
   * The Check now button's label.
   *
   * @returns The label text.
   */
  protected checkNowText(): string {
    void this.state.env.locale()
    return this.state.env.t('ide.chat.autoCheckNow', undefined, { defaultValue: 'Check now' })
  }

  /**
   * The Resume button's label.
   *
   * @returns The label text.
   */
  protected resumeText(): string {
    void this.state.env.locale()
    return this.state.env.t('ide.chat.autoFixResume', undefined, { defaultValue: 'Resume' })
  }

  /**
   * The Pause button's label.
   *
   * @returns The label text.
   */
  protected pauseText(): string {
    void this.state.env.locale()
    return this.state.env.t('ide.chat.autoFixPause', undefined, { defaultValue: 'Pause' })
  }

  /**
   * The Cancel button's label.
   *
   * @returns The label text.
   */
  protected cancelText(): string {
    void this.state.env.locale()
    return this.state.env.t('ide.chat.autoFixCancel', undefined, { defaultValue: 'Cancel' })
  }

  /** Immediately starts deferred verification. */
  protected checkNow(): void {
    this.autoCheckSlice.dispatchAutoCheck({ type: 'start' })
  }

  /** Resumes the countdown. */
  protected resume(): void {
    this.autoCheckSlice.dispatchAutoCheck({ type: 'resume' })
  }

  /** Pauses the countdown. */
  protected pause(): void {
    this.autoCheckSlice.dispatchAutoCheck({ type: 'pause' })
  }

  /** Cancels the countdown and aborts any in-flight check. */
  protected cancel(): void {
    this.autoCheckSlice.cancelAutoCheck()
  }
}
