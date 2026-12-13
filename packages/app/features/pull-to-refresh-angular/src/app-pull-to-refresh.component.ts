/**
 * Angular PullToRefresh component (React parity).
 *
 * @module
 */

import {
  Component,
  type OnChanges,
  type OnDestroy,
  type OnInit,
  signal,
  type SimpleChanges,
} from '@angular/core'

import { useTranslation } from '@molecule/app-angular'
import { getClassMap } from '@molecule/app-ui'

import { createPullToRefresh } from './controller.js'
import type {
  PullToRefreshController,
  PullToRefreshProps,
  PullToRefreshState,
  PullToRefreshTriggerMode,
} from './types.js'

const INITIAL_STATE: PullToRefreshState = { phase: 'idle', distance: 0, progress: 0 }

/**
 * Pull-to-refresh indicator and touch gesture wrapper (Angular counterpart of
 * `@molecule/app-pull-to-refresh-react`).
 */
@Component({
  selector: 'div[mol-pull-to-refresh]',
  standalone: true,
  inputs: [
    'onRefresh',
    'threshold',
    'slack',
    'cooldownMs',
    'disabled',
    'triggerMode',
    'pullLabel',
    'releaseLabel',
    'refreshingLabel',
    'renderIndicator',
    'className',
    'children',
  ],
  host: {
    'data-mol-id': 'pull-to-refresh',
    '[attr.data-phase]': 'state().phase',
    '[attr.data-pull]': 'roundedPull()',
    '[class]': 'className ?? null',
  },
  template: `
    @if (state().phase !== 'idle') {
      <div role="status" aria-live="polite" [attr.aria-label]="label()" [class]="overlayClass()">
        <span [class]="pillClass()">{{ label() }}</span>
      </div>
    }
    <ng-content />
  `,
})
export class PullToRefresh implements PullToRefreshProps, OnInit, OnChanges, OnDestroy {
  /** Callback invoked when a pull triggers a refresh. */
  onRefresh!: () => void | Promise<void>
  /** Pull distance in pixels (after `slack`) required to trigger refresh. Defaults to `80`. */
  threshold?: number
  /** Initial drag deadzone in pixels ignored before pulling starts. Defaults to `10`. */
  slack?: number
  /** Post-refresh cooldown in milliseconds before another pull triggers. Defaults to `1500`. */
  cooldownMs?: number
  /** Disables pull-to-refresh gesture handling while `true`. Defaults to `false`. */
  disabled?: boolean
  /** Trigger refresh on touch release (`'release'`, default) or immediately at threshold (`'threshold'`). */
  triggerMode?: PullToRefreshTriggerMode
  /** Custom label while pulling below threshold. */
  pullLabel?: string
  /** Custom label once threshold is reached. */
  releaseLabel?: string
  /** Custom label while refresh is running. */
  refreshingLabel?: string
  /** Optional custom indicator renderer receiving live gesture state. */
  renderIndicator?: (state: PullToRefreshState) => unknown
  /** Extra classes applied to the indicator container. */
  className?: string
  /** Optional projected content descriptor. */
  children?: unknown

  /** Active i18n translator. */
  private readonly translation = useTranslation()

  /** Live gesture state signal. */
  readonly state = signal<PullToRefreshState>(INITIAL_STATE)

  /** Active DOM touch controller. */
  private controller: PullToRefreshController | null = null

  /** Rounded pull distance in pixels for `data-pull`. */
  roundedPull(): number {
    return Math.round(this.state().distance)
  }

  /** Localized status text for the active gesture phase. */
  label(): string {
    const current = this.state()
    if (current.phase === 'refreshing') {
      return (
        this.refreshingLabel ??
        this.translation.t('pullToRefresh.refreshing', undefined, { defaultValue: 'Refreshing…' })
      )
    }
    if (current.phase === 'ready') {
      return (
        this.releaseLabel ??
        this.translation.t('pullToRefresh.release', undefined, {
          defaultValue: 'Release to refresh',
        })
      )
    }
    return (
      this.pullLabel ??
      this.translation.t('pullToRefresh.pull', undefined, { defaultValue: 'Pull to refresh' })
    )
  }

  /** Resolved ClassMap class string for the fixed status overlay. */
  overlayClass(): string {
    const cm = getClassMap()
    return cm.cn(
      cm.position('fixed'),
      cm.zIndex(40),
      cm.offset('top', 2),
      cm.offset('left', 0),
      cm.offset('right', 0),
      cm.flex({ justify: 'center' }),
    )
  }

  /** Resolved ClassMap class string for the default indicator pill. */
  pillClass(): string {
    const cm = getClassMap()
    return cm.cn(
      cm.surface,
      cm.sp('px', 3),
      cm.sp('py', 1),
      cm.cornerRadius('full'),
      cm.textSize('xs'),
      cm.fontWeight('medium'),
      cm.textColor('secondary'),
    )
  }

  /** Attaches the touch controller when the component initializes. */
  ngOnInit(): void {
    this.mountController()
  }

  /** Re-attaches the touch controller when gesture configuration inputs change. */
  ngOnChanges(changes: SimpleChanges): void {
    if (
      changes.threshold ||
      changes.slack ||
      changes.cooldownMs ||
      changes.disabled ||
      changes.triggerMode
    ) {
      this.mountController()
    }
  }

  /** Cleans up DOM listeners on destroy. */
  ngOnDestroy(): void {
    this.controller?.destroy()
    this.controller = null
  }

  /** Tears down any existing controller and binds a fresh one with current inputs. */
  private mountController(): void {
    this.controller?.destroy()
    this.controller = createPullToRefresh({
      onRefresh: () => this.onRefresh?.(),
      threshold: this.threshold ?? 80,
      slack: this.slack ?? 10,
      cooldownMs: this.cooldownMs ?? 1500,
      disabled: this.disabled ?? false,
      triggerMode: this.triggerMode ?? 'release',
      onStateChange: (next) => this.state.set(next),
    })
  }
}
