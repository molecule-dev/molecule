/**
 * NotificationsSection component (React parity).
 *
 * @module
 */

import {
  type AfterViewInit,
  Component,
  computed,
  DestroyRef,
  effect,
  ElementRef,
  EventEmitter,
  inject,
  type OnInit,
  Output,
  signal,
  untracked,
  ViewChild,
} from '@angular/core'

import {
  MolPlacement,
  setElementPresent,
  useHttpClient,
  usePlacement,
  useTranslation,
} from '@molecule/app-angular'
import { usePush } from '@molecule/app-angular/push'
import { serverErrorMessage } from '@molecule/app-http'
import type { PushToggleResult } from '@molecule/app-push'
import {
  disablePushOnCurrentDevice,
  enablePushOnCurrentDevice,
  readCurrentDevicePushEnabled,
} from '@molecule/app-push'
import type { UIClassMap } from '@molecule/app-ui'
import { getClassMap } from '@molecule/app-ui'
import { Flex, Switch } from '@molecule/app-ui-angular'

import { ControlledSwitchSync } from './controlled-switch.js'
import {
  CollapsibleSectionState,
  sectionRootClass,
  SettingsSectionFrame,
} from './section-chrome.js'
import type { SettingsSectionCollapsibleProps } from './types.js'

/** Return type accepted by custom {@link NotificationsSectionProps.onEnable} / `onDisable` handlers. */
export type PushToggleOutcome = boolean | PushToggleResult | void

/** Props for `NotificationsSection`. */
export interface NotificationsSectionProps extends SettingsSectionCollapsibleProps {
  /** Additional content projected into the section from the host template. */
  children?: unknown
  /** Additional classes on the section root. */
  className?: string
  /** Optional controlled enabled state; skips the initial device status fetch when set. */
  enabled?: boolean
  /** Custom initial status loader replacing `readCurrentDevicePushEnabled(http)`. */
  loadEnabled?: () => Promise<boolean>
  /** Custom enable handler replacing `enablePushOnCurrentDevice(...)` (for example, account-ownership reconciliation). */
  onEnable?: () => Promise<PushToggleOutcome>
  /** Custom disable handler replacing `disablePushOnCurrentDevice(...)`. */
  onDisable?: () => Promise<PushToggleOutcome>
  /** Hide the section when the browser lacks Push/Notification APIs. Defaults to `false`. */
  hideWhenUnsupported?: boolean
  /** Called after successfully enabling or disabling push on the current device. */
  onToggle?: (enabled: boolean) => void
  /** Optional `data-mol-id` attribute applied to the root section element. */
  dataMolId?: string
}

/**
 * Type guard for a structured {@link PushToggleResult} returned by custom toggle handlers.
 * @param value - Value returned by `onEnable` or `onDisable`.
 * @returns True when `value` is a structured `PushToggleResult`.
 */
function isPushResult(value: unknown): value is PushToggleResult {
  return typeof value === 'object' && value !== null && 'ok' in value
}

/**
 * Checks whether the current runtime exposes browser Push/Notification APIs.
 * @returns True when Notification, PushManager, and navigator.serviceWorker are present.
 */
function browserSupportsPush(): boolean {
  return (
    'Notification' in globalThis &&
    'PushManager' in globalThis &&
    typeof navigator !== 'undefined' &&
    'serviceWorker' in navigator
  )
}

/**
 * NotificationsSection component.
 *
 * Push-notification toggle section — the full receive-side enable chain:
 * browser permission → runtime VAPID public key
 * (`GET /api/devices/push/public-key`) → `pushManager.subscribe` with
 * `applicationServerKey` → PATCH the subscription onto the current device
 * row (`/api/devices/:id { pushSubscription, hasPushSubscription }`), which
 * is where the api-side push fan-outs look for it. The host IS the
 * `<section>` React renders.
 *
 * Initial state reflects SERVER truth (the current device row's
 * `hasPushSubscription`), and every failure surfaces as an honest inline
 * message — a dev build without a service worker fails fast instead of
 * hanging the switch. Pass `onEnable` / `onDisable` to wrap custom browser-
 * subscription ownership reconciliation behind the stock switch.
 */
@Component({
  selector: 'section[mol-settings-notifications]',
  standalone: true,
  hostDirectives: [MolPlacement],
  imports: [Flex, SettingsSectionFrame, Switch],
  inputs: [
    'className',
    'dataMolId',
    'variant',
    'collapsible',
    'defaultOpen',
    'open',
    'onOpenChange',
    'summary',
    'enabled',
    'loadEnabled',
    'onEnable',
    'onDisable',
    'hideWhenUnsupported',
    'onToggle',
  ],
  outputs: ['openChange'],
  host: {
    '[class]': 'rootClass()',
    '[attr.aria-labelledby]': 'section.ids.headingId',
    '[attr.data-mol-id]': 'dataMolId ?? null',
  },
  template: `@if (!isHidden()) {
    <mol-settings-section-frame
      [title]="t('settings.notifications', undefined, { defaultValue: 'Notifications' })"
      [headingId]="section.ids.headingId"
      [contentId]="section.ids.contentId"
      [dataMolId]="dataMolId"
      [collapsible]="collapsible"
      [isOpen]="section.isOpen()"
      [summary]="autoSummary()"
      (toggle)="toggleOpen()"
    >
      <div mol-flex [align]="'center'" [justify]="'between'">
        <span [class]="cm.textSize('sm')">{{
          t('settings.pushNotifications', undefined, { defaultValue: 'Push notifications' })
        }}</span>
        <mol-switch
          #pushSwitch
          [checked]="isEnabled()"
          [disabled]="busy()"
          [attr.aria-label]="
            t('settings.pushNotifications', undefined, { defaultValue: 'Push notifications' })
          "
          (change)="pushToggleChanged($event)"
          [size]="'sm'"
          data-mol-id="settings-push-toggle"
        ></mol-switch>
      </div>
      @if (error(); as pushError) {
        <p
          [class]="cm.cn(cm.textSize('xs'), cm.textError, cm.sp('mt', 3))"
          role="alert"
          data-mol-id="settings-push-error"
        >
          {{ pushError }}
        </p>
      }
      <div #childrenWrap [class]="cm.sp('mt', 3)"><ng-content></ng-content></div>
    </mol-settings-section-frame>
  }`,
})
export class NotificationsSection implements OnInit, AfterViewInit, NotificationsSectionProps {
  /** Additional classes on the section root. */
  className?: string
  /** Optional `data-mol-id` attribute applied to the root section element. */
  dataMolId?: string
  /** Visual framing: bordered rounded card (`'card'`, default) or unboxed (`'plain'`). */
  variant?: 'card' | 'plain' = 'card'
  /** Called when the user toggles a collapsible section. */
  onOpenChange?: (open: boolean) => void
  /** Optional one-line muted state summary shown under the header while collapsed. */
  summary?: string
  /** Emits whenever the user toggles a collapsible section. */
  @Output() readonly openChange = new EventEmitter<boolean>()

  /** Shared collapsible state and generated heading/region ids. */
  protected readonly section = new CollapsibleSectionState()

  /** Render the section heading as an expand/collapse toggle. Defaults to `false`. */
  get collapsible(): boolean {
    return this.section.collapsible
  }

  /**
   * Sets whether the section is collapsible.
   * @param value - Boolean or bare attribute value.
   */
  set collapsible(value: boolean | '' | undefined) {
    this.section.collapsible = value
  }

  /** Initial expanded state when `collapsible` is `true` and uncontrolled. Defaults to `true`. */
  get defaultOpen(): boolean {
    return this.section.defaultOpen
  }

  /**
   * Sets the initial uncontrolled open state.
   * @param value - Boolean or bare attribute value.
   */
  set defaultOpen(value: boolean | '' | undefined) {
    this.section.defaultOpen = value
  }

  /** Controlled expanded state when `collapsible` is `true`. */
  get open(): boolean | undefined {
    return this.section.open
  }

  /**
   * Sets the controlled expanded state.
   * @param value - Boolean, bare attribute value, or `undefined` for uncontrolled mode.
   */
  set open(value: boolean | '' | undefined) {
    this.section.open = value
  }
  /** Custom enable handler replacing `enablePushOnCurrentDevice(...)`. */
  onEnable?: () => Promise<PushToggleOutcome>
  /** Custom disable handler replacing `disablePushOnCurrentDevice(...)`. */
  onDisable?: () => Promise<PushToggleOutcome>
  /** Called after successfully enabling or disabling push on the current device. */
  onToggle?: (enabled: boolean) => void

  private readonly controlledEnabled = signal<boolean | undefined>(undefined)
  private readonly loadEnabledSignal = signal<(() => Promise<boolean>) | undefined>(undefined)
  private readonly hideWhenUnsupportedSignal = signal(false)

  /** Optional controlled enabled state; skips the initial device status fetch when set. */
  get enabled(): boolean | undefined {
    return this.controlledEnabled()
  }

  /**
   * Sets the controlled enabled state.
   * @param value - Controlled state, or undefined to read from the server/loader.
   */
  set enabled(value: boolean | undefined) {
    this.controlledEnabled.set(value)
  }

  /** Custom initial status loader replacing `readCurrentDevicePushEnabled(http)`. */
  get loadEnabled(): (() => Promise<boolean>) | undefined {
    return this.loadEnabledSignal()
  }

  /**
   * Sets the custom initial status loader.
   * @param value - Loader returning the current push enabled boolean.
   */
  set loadEnabled(value: (() => Promise<boolean>) | undefined) {
    this.loadEnabledSignal.set(value)
  }

  /** Hide the section when the browser lacks Push/Notification APIs. Defaults to `false`. */
  get hideWhenUnsupported(): boolean {
    return this.hideWhenUnsupportedSignal()
  }

  /**
   * Sets whether to hide the section in browsers without Push/Notification APIs.
   * @param value - True to hide when unsupported.
   */
  set hideWhenUnsupported(value: boolean | undefined) {
    this.hideWhenUnsupportedSignal.set(Boolean(value))
  }

  /** Reactive translation, read in the injection context. */
  protected readonly i18n = useTranslation()

  /** The translation function for the template. */
  protected t = this.i18n.t

  private readonly http = useHttpClient()

  /** The push provider's permission/registration actions. */
  private readonly push = usePush()

  /** Internal push enabled state (used when `enabled` input is uncontrolled). */
  private readonly internalEnabled = signal(false)

  /** Effective push enabled state (controlled input wins over internal state). */
  protected readonly isEnabled = computed(() => {
    const controlled = this.controlledEnabled()
    return controlled !== undefined ? controlled : this.internalEnabled()
  })

  /** Whether an enable/disable chain is running (the switch is disabled). */
  protected readonly busy = signal(false)
  /** The inline failure message, or null. */
  protected readonly error = signal<string | null>(null)

  /** The push switch's host element (the hidden checkbox lives inside). */
  @ViewChild('pushSwitch', { read: ElementRef }) pushSwitch?: ElementRef<HTMLElement>
  /** Wrapper around projected children (detached when empty). */
  @ViewChild('childrenWrap') private childrenWrap?: ElementRef<HTMLDivElement>

  /** The controlled-`checked` sync (created once the host exists). */
  private sync?: ControlledSwitchSync

  /** The bonded ClassMap (styling tokens resolve at render time). */
  protected readonly cm: UIClassMap = getClassMap()

  private readonly host: ElementRef<HTMLElement> = inject(ElementRef)
  private destroyed = false
  private loadGeneration = 0

  /**
   * Wires host visibility for `hideWhenUnsupported`, controlled switch syncing,
   * and reactive status loading.
   */
  constructor() {
    inject(DestroyRef).onDestroy(() => {
      this.destroyed = true
    })
    usePlacement((hasContent) => {
      setElementPresent(this.host.nativeElement, !this.isHidden())
      const wrap = this.childrenWrap?.nativeElement
      if (wrap) setElementPresent(wrap, hasContent(wrap))
    })
    let firstEffectRun = true
    effect(() => {
      void this.controlledEnabled()
      void this.loadEnabledSignal()
      if (firstEffectRun) {
        firstEffectRun = false
        return
      }
      untracked(() => this.refreshEnabledState())
    })
    // React's controlled `checked` re-render, as an effect (view hooks are
    // skipped by signal-driven refreshes).
    effect(() => {
      const checked = this.isEnabled()
      untracked(() => this.runSync(checked))
    })
  }

  /**
   * Whether the section is hidden because push is unsupported and `hideWhenUnsupported` is set.
   * @returns True when the section should render nothing.
   */
  protected isHidden(): boolean {
    return this.hideWhenUnsupportedSignal() && !browserSupportsPush()
  }

  /**
   * Reads the initial push status once inputs are bound (React's mount effect).
   */
  ngOnInit(): void {
    this.section.init()
    this.refreshEnabledState()
  }

  /** Computes the root `<section>` class list. */
  protected rootClass(): string | null {
    return sectionRootClass(this.cm, this.variant ?? 'card', this.className) || null
  }

  /** Resolves the collapsed summary (explicit `summary` or On/Off state). */
  protected autoSummary(): string {
    return (
      this.summary ??
      (this.isEnabled()
        ? this.t('settings.twoFactorOn', undefined, { defaultValue: 'On' })
        : this.t('status.off', undefined, { defaultValue: 'Off' }))
    )
  }

  /** Toggles the collapsible section state. */
  protected toggleOpen(): void {
    this.section.toggle(this.onOpenChange, this.openChange)
  }

  /** Captures the mount-time attribute state (hooks run on the mount passes). */
  ngAfterViewInit(): void {
    this.runSync(this.isEnabled())
  }

  /** Refreshes `internalEnabled` from `controlledEnabled`, `loadEnabled`, or server truth. */
  private refreshEnabledState(): void {
    const generation = ++this.loadGeneration
    const controlled = this.controlledEnabled()
    if (controlled !== undefined) {
      this.internalEnabled.set(controlled)
      return
    }
    const loader = this.loadEnabledSignal() ?? (() => readCurrentDevicePushEnabled(this.http))
    // Server truth for THIS device; resolves false (never throws) when the
    // devices endpoint is unavailable.
    void loader()
      .then((serverEnabled) => {
        if (!this.destroyed && generation === this.loadGeneration) {
          this.internalEnabled.set(Boolean(serverEnabled))
        }
      })
      .catch((_error) => {
        // Status probe is best-effort; switch stays off until user interacts.
      })
  }

  /**
   * Runs the controlled-`checked` sync once the switch host exists.
   * @param checked - The controlled value this render shows.
   */
  private runSync(checked: boolean): void {
    if (!this.sync && this.pushSwitch) {
      this.sync = new ControlledSwitchSync(this.pushSwitch.nativeElement)
    }
    this.sync?.sync(checked)
  }

  /**
   * The switch's change: the hidden checkbox's `checked` at emit time (React
   * reads `e.target.checked` before its controlled restore).
   * @param event - The native change event the UI Switch re-emitted.
   */
  protected pushToggleChanged(event: Event): void {
    const checked = (event.target as HTMLInputElement | null)?.checked ?? false
    void this.handleToggle(checked)
  }

  /**
   * Generic fallback failure copy.
   * @returns Localized fallback error string.
   */
  private genericFailure(): string {
    return this.t('settings.pushUpdateFailed', undefined, {
      defaultValue: 'Could not update push notification settings.',
    })
  }

  /**
   * The localized message for one toggle failure (React's `failureMessage`).
   * @param result - The failed toggle result.
   * @returns The message text.
   */
  private failureMessage(result: Extract<PushToggleResult, { ok: false }>): string {
    switch (result.reason) {
      case 'permission-denied':
        return this.t('settings.pushPermissionDenied', undefined, {
          defaultValue: 'Notification permission was denied.',
        })
      case 'server-unconfigured':
        return this.t('settings.pushServerUnavailable', undefined, {
          defaultValue: 'Push notifications are not configured on this server.',
        })
      case 'register-failed':
        // The push provider throws already-localized messages (not supported /
        // no service worker in a dev build / push-service rejection).
        return result.message || this.genericFailure()
      case 'persist-failed':
        // `result.message` here is the HTTP client's error (a status line or a
        // network error), not text written for the user, so it is not shown.
        return this.genericFailure()
    }
  }

  /**
   * Runs one enable/disable chain (React's `handleToggle`).
   * @param next - Whether the switch turned on.
   */
  private async handleToggle(next: boolean): Promise<void> {
    if (this.busy()) return
    this.busy.set(true)
    this.error.set(null)
    try {
      if (next) {
        if (this.onEnable) {
          const outcome = await this.onEnable()
          if (outcome === false) {
            this.error.set(this.genericFailure())
          } else if (isPushResult(outcome) && !outcome.ok) {
            this.error.set(this.failureMessage(outcome))
          } else {
            this.internalEnabled.set(true)
            this.onToggle?.(true)
          }
        } else {
          const result = await enablePushOnCurrentDevice({
            http: this.http,
            requestPermission: this.push.requestPermission,
            register: this.push.register,
          })
          if (result.ok) {
            this.internalEnabled.set(true)
            this.onToggle?.(true)
          } else {
            this.error.set(this.failureMessage(result))
          }
        }
      } else if (this.onDisable) {
        const outcome = await this.onDisable()
        this.internalEnabled.set(false)
        if (outcome === false) {
          this.error.set(this.genericFailure())
        } else if (isPushResult(outcome) && !outcome.ok) {
          this.error.set(this.failureMessage(outcome))
        } else {
          this.onToggle?.(false)
        }
      } else {
        const result = await disablePushOnCurrentDevice({
          http: this.http,
          unregister: this.push.unregister,
        })
        // The switch goes off locally either way; a failed server clear is
        // still reported so the user knows sends may continue.
        this.internalEnabled.set(false)
        if (result.ok) {
          this.onToggle?.(false)
        } else {
          this.error.set(this.failureMessage(result))
        }
      }
    } catch (err) {
      this.error.set(
        serverErrorMessage(err) ?? (err instanceof Error ? err.message : this.genericFailure()),
      )
    } finally {
      this.busy.set(false)
    }
  }
}
