/**
 * DevicesSection component (React parity).
 *
 * @module
 */

import { NgTemplateOutlet } from '@angular/common'
import {
  Component,
  computed,
  DestroyRef,
  effect,
  type ElementRef,
  EventEmitter,
  inject,
  type OnInit,
  Output,
  signal,
  type TemplateRef,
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
import { serverErrorMessage } from '@molecule/app-http'
import type { UIClassMap } from '@molecule/app-ui'
import { getClassMap } from '@molecule/app-ui'
import { Alert, Button, Flex, Icon, Input, Modal, Spinner } from '@molecule/app-ui-angular'

import {
  CollapsibleSectionState,
  sectionRootClass,
  SettingsSectionFrame,
} from './section-chrome.js'
import type { Device, SettingsSectionCollapsibleProps } from './types.js'

/** Props for `DevicesSection` — the same props React's `DevicesSection` accepts. */
export interface DevicesSectionProps extends SettingsSectionCollapsibleProps {
  /**
   * Custom trailing element per device row, replacing the built-in revoke
   * control. It is a template in Angular (its context carries the device as
   * `$implicit`); pass an empty template to suppress the control entirely.
   */
  renderRowIcon?: TemplateRef<unknown> | null
  /** Additional content projected into the section from the host template. */
  children?: unknown
  /** Additional classes on the section root. */
  className?: string
  /** Optional `id` on the section heading, linked to `<section aria-labelledby>`. */
  headingId?: string
  /** Optional `data-mol-id` attribute applied to the root section element. */
  dataMolId?: string
  /** Optional caller-supplied device list (skips the built-in `GET /api/devices` fetch). */
  devices?: readonly Device[]
  /** Show a Rename action and built-in rename modal for each device. Defaults to `false` (auto-enabled when `onRename` is provided). */
  allowRename?: boolean
  /** Custom device rename handler replacing `PATCH /api/devices/:id`. */
  onRename?: (device: Device, name: string) => void | Promise<void>
  /** Custom device revoke handler replacing `DELETE /api/devices/:id`. */
  onRevoke?: (device: Device) => void | Promise<void>
  /** Keep devices revoked during this panel session visible in the list marked "Revoked". Defaults to `false`. */
  keepRevokedVisible?: boolean
  /** Show the device count next to the heading. Defaults to `false`. */
  showCount?: boolean
  /** Show `device.lastSeen` under each device name when present. Defaults to `false`. */
  showLastSeen?: boolean
}

/**
 * DevicesSection component.
 *
 * Devices section — lists the user's registered devices, lets them rename
 * devices (when `allowRename` / `onRename` is set), and lets them revoke
 * (sign out) any device other than the one they're currently using.
 * The host IS the `<section>` React renders.
 *
 * Revoking deletes the device row (`DELETE /api/devices/:id`). The API's
 * authorization layer enforces server-side revocation: it rejects that
 * device's session the next time it makes a request (within the
 * device-exists cache TTL), so the removed device is actually signed out —
 * not just hidden from the list. The current device is labelled
 * "This device" and is not revocable here (use Sign out for the current
 * session). Recreates molecule v1's device-revocation behaviour.
 *
 * Apps that want a different trailing element per row can pass a
 * `renderRowIcon` template (its context carries the device as `$implicit`
 * and `a0`, the way the conformance kit maps a React render function), which
 * then replaces the built-in revoke control; pass an empty template to
 * suppress it entirely.
 */
@Component({
  selector: 'section[mol-settings-devices]',
  standalone: true,
  hostDirectives: [MolPlacement],
  imports: [
    Alert,
    Button,
    Flex,
    Icon,
    Input,
    Modal,
    NgTemplateOutlet,
    SettingsSectionFrame,
    Spinner,
  ],
  inputs: [
    'renderRowIcon',
    'className',
    'headingId',
    'dataMolId',
    'variant',
    'collapsible',
    'defaultOpen',
    'open',
    'onOpenChange',
    'summary',
    'devices',
    'allowRename',
    'onRename',
    'onRevoke',
    'keepRevokedVisible',
    'showCount',
    'showLastSeen',
  ],
  outputs: ['openChange'],
  host: {
    '[class]': 'rootClass()',
    '[attr.aria-labelledby]': 'resolvedHeadingId()',
    '[attr.data-mol-id]': 'dataMolId ?? null',
  },
  // prettier-ignore
  template: `<ng-template #deviceTrailing let-device
      >@if (renderRowIcon) {<ng-container
        [ngTemplateOutlet]="renderRowIcon"
        [ngTemplateOutletContext]="rowContext(device)"
      />} @else if (isRevoked(device)) {<span [class]="cm.cn(cm.textSize('xs'), cm.textError)" data-mol-id="device-revoked">{{ t('settings.deviceRevoked', undefined, { defaultValue: 'Device Revoked' }) }}</span>} @else if (isConfirming(device)) {<div mol-flex [align]="'center'" [gap]="'sm'" [wrap]="'wrap'">
        <button
          mol-button
          [variant]="'ghost'"
          [size]="'sm'"
          [className]="buttonNoWrap()"
          [disabled]="isRevoking(device)"
          (click)="confirmingId.set(null)"
        >
          {{ t('common.cancel', undefined, { defaultValue: 'Cancel' }) }}
        </button>
        <button
          mol-button
          [color]="'error'"
          [size]="'sm'"
          [className]="buttonNoWrap()"
          [loading]="isRevoking(device)"
          [attr.aria-label]="
            t(
              'settings.confirmRevokeDeviceNamed',
              { name: deviceDisplayName(device) },
              { defaultValue: 'Confirm revoke {{name}}' }
            )
          "
          (click)="revoke(device)"
          data-mol-id="device-revoke-confirm"
        >
          {{ t('settings.signOutDevice', undefined, { defaultValue: 'Sign out' }) }}
        </button>
      </div>} @else if (renameEnabled()) {<div mol-flex [align]="'center'" [gap]="'sm'" [wrap]="'wrap'">
        <button
          mol-button
          [variant]="'ghost'"
          [size]="'sm'"
          [className]="buttonNoWrap()"
          [attr.aria-label]="
            t(
              'settings.renameDeviceNamed',
              { name: deviceDisplayName(device) },
              { defaultValue: 'Rename {{name}}' }
            )
          "
          (click)="openRename(device)"
          data-mol-id="device-rename"
        >
          {{ t('settings.renameDevice', undefined, { defaultValue: 'Rename' }) }}
        </button>
        @if (!device.isCurrent) {
          <button
            mol-button
            [variant]="'ghost'"
            [size]="'sm'"
            [className]="buttonNoWrap()"
            [attr.aria-label]="
              t(
                'settings.revokeDeviceNamed',
                { name: deviceDisplayName(device) },
                { defaultValue: 'Revoke {{name}}' }
              )
            "
            (click)="confirmingId.set(device.id)"
            data-mol-id="device-revoke"
          >
            {{ t('settings.signOutDevice', undefined, { defaultValue: 'Sign out' }) }}
          </button>
        }
      </div>} @else if (device.isCurrent) {<svg
        mol-icon-root
        [name]="'chevron-right'"
        [size]="16"
        [className]="cm.textSubtle"
      ></svg>} @else {<button
        mol-button
        [variant]="'ghost'"
        [size]="'sm'"
        [className]="buttonNoWrap()"
        [attr.aria-label]="
          t(
            'settings.revokeDeviceNamed',
            { name: deviceDisplayName(device) },
            { defaultValue: 'Revoke {{name}}' }
          )
        "
        (click)="confirmingId.set(device.id)"
        data-mol-id="device-revoke"
      >
        {{ t('settings.signOutDevice', undefined, { defaultValue: 'Sign out' }) }}
      </button>}</ng-template
    ><ng-template #devicesHeaderAddon
      >@if (showHeaderCount()) {<span
        [class]="cm.cn(cm.textSize('xs'), cm.textSubtle)"
        data-mol-id="device-count"
        >{{ deviceCountLabel() }}</span
      >}@if (loading()) {<div mol-spinner [size]="'xs'"></div>}</ng-template
    ><mol-settings-section-frame
      [title]="t('settings.devices', undefined, { defaultValue: 'Devices' })"
      [headingId]="resolvedHeadingId()"
      [contentId]="section.ids.contentId"
      [dataMolId]="dataMolId"
      [collapsible]="collapsible"
      [isOpen]="section.isOpen()"
      [headerAddon]="showHeaderCount() || loading() ? devicesHeaderAddon : undefined"
      [summary]="autoSummary()"
      (toggle)="toggleOpen()"
    >
      @if (listedDevices().length > 0) {
        <ul [class]="cm.stack(3)">
          @for (device of listedDevices(); track device.id) {
            <li data-mol-id="device" [attr.data-device-id]="device.id">
              @if (stackedActions()) {
                <div [class]="cm.cn(cm.stack(2), cm.textSize('sm'), cm.sp('py', 1))">
                  <span [class]="cm.minW(0)">{{ device.name || device.platform }}@if (device.isCurrent) {<span [class]="cm.cn(cm.textSize('xs'), cm.textSubtle, cm.sp('ml', 2))">{{ t('settings.thisDevice', undefined, { defaultValue: 'This Device' }) }}</span>}@if (showLastSeen && device.lastSeen) {<span [class]="cm.cn(cm.display('block'), cm.textSize('xs'), cm.textMuted)">{{ device.lastSeen }}</span>}</span>
                  <ng-container [ngTemplateOutlet]="deviceTrailing" [ngTemplateOutletContext]="{ $implicit: device }" />
                </div>
              } @else {
                <div
                  mol-flex
                  [align]="'center'"
                  [justify]="'between'"
                  [gap]="'sm'"
                  [className]="cm.cn(cm.textSize('sm'), cm.sp('py', 1))"
                >
                  <span [class]="cm.minW(0)">{{ device.name || device.platform }}@if (device.isCurrent) {<span [class]="cm.cn(cm.textSize('xs'), cm.textSubtle, cm.sp('ml', 2))">{{ t('settings.thisDevice', undefined, { defaultValue: 'This Device' }) }}</span>}@if (showLastSeen && device.lastSeen) {<span [class]="cm.cn(cm.display('block'), cm.textSize('xs'), cm.textMuted)">{{ device.lastSeen }}</span>}</span>
                  <ng-container [ngTemplateOutlet]="deviceTrailing" [ngTemplateOutletContext]="{ $implicit: device }" />
                </div>
              }
              @if (isConfirming(device)) {
                <p [class]="cm.cn(cm.textSize('xs'), cm.textMuted, cm.sp('mt', 2))">
                  {{
                    t('settings.revokeDeviceWarning', undefined, {
                      defaultValue: "This device's access will be revoked shortly. Sign it out?",
                    })
                  }}
                </p>
              }
              @if (revokeError(device); as errMsg) {
                <p role="alert" [class]="cm.cn(cm.textSize('xs'), cm.textError, cm.sp('mt', 2))">
                  {{ errMsg }}
                </p>
              }
            </li>
          }
        </ul>
      } @else {
        @if (!loading()) {
          <p [class]="cm.cn(cm.textSize('sm'), cm.textMuted)">
            {{ t('settings.noDevices', undefined, { defaultValue: 'No devices found' }) }}
          </p>
        }
      }
      <div #childrenWrap [class]="cm.sp('mt', 3)"><ng-content></ng-content></div>
    </mol-settings-section-frame>
    @if (renameEnabled()) {
      <mol-modal
        [open]="renamingDevice() !== null"
        (close)="closeRename()"
        [title]="t('settings.renameDeviceTitle', undefined, { defaultValue: 'Rename device' })"
      >
        @if (renameError(); as err) {
          <div mol-alert [status]="'error'" [className]="cm.sp('mb', 4)">{{ err }}</div>
        }
        <form novalidate [class]="cm.stack(4)" (submit)="submitRename($event)">
          <div>
            <div
              mol-input
              [id]="'rename-device-name'"
              [label]="t('settings.deviceName', undefined, { defaultValue: 'Device name' })"
              type="text"
              maxlength="100"
              [required]="true"
              [value]="renameValue()"
              (change)="renameValue.set($any($event.target).value)"
              data-mol-id="device-rename-input"
            ></div>
          </div>
          <button
            mol-button
            type="submit"
            [fullWidth]="true"
            [loading]="renaming()"
            data-mol-id="device-rename-save"
          >
            @if (renaming()) {
              {{ t('settings.saving', undefined, { defaultValue: 'Saving...' }) }}
            } @else {
              {{ t('settings.save', undefined, { defaultValue: 'Save' }) }}
            }
          </button>
        </form>
      </mol-modal>
    }`,
})
export class DevicesSection implements OnInit, DevicesSectionProps {
  /**
   * A custom trailing element per row (React's `renderRowIcon` callback).
   * The template's context carries the device as `$implicit` / `a0`; giving
   * one replaces the built-in revoke control.
   */
  renderRowIcon?: TemplateRef<unknown> | null
  /** Additional classes on the section root. */
  className?: string
  /** Optional `id` on the section heading, linked to `<section aria-labelledby>`. */
  headingId?: string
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

  /** Wrapper around projected children (detached when empty). */
  @ViewChild('childrenWrap') private childrenWrap?: ElementRef<HTMLDivElement>

  /** Custom device revoke handler replacing `DELETE /api/devices/:id`. */
  onRevoke?: (device: Device) => void | Promise<void>
  /** Show the device count next to the heading. Defaults to `false`. */
  showCount?: boolean = false
  /** Show `device.lastSeen` under each device name when present. Defaults to `false`. */
  showLastSeen?: boolean = false

  private readonly controlledDevices = signal<readonly Device[] | undefined>(undefined)
  private readonly allowRenameSignal = signal<boolean | undefined>(undefined)
  private readonly onRenameSignal = signal<DevicesSectionProps['onRename']>(undefined)
  private readonly keepRevokedVisibleSignal = signal(false)

  /** Optional caller-supplied device list (skips the built-in `GET /api/devices` fetch). */
  get devices(): readonly Device[] | undefined {
    return this.controlledDevices()
  }

  /**
   * Sets the controlled device list.
   * @param value - Device list, or undefined to fetch from `/api/devices`.
   */
  set devices(value: readonly Device[] | undefined) {
    this.controlledDevices.set(value)
  }

  /** Show a Rename action and built-in rename modal for each device. */
  get allowRename(): boolean | undefined {
    return this.allowRenameSignal()
  }

  /**
   * Sets whether device renaming is enabled.
   * @param value - True to show the Rename button and modal.
   */
  set allowRename(value: boolean | undefined) {
    this.allowRenameSignal.set(value)
  }

  /** Custom device rename handler replacing `PATCH /api/devices/:id`. */
  get onRename(): DevicesSectionProps['onRename'] {
    return this.onRenameSignal()
  }

  /**
   * Sets the custom device rename handler.
   * @param value - Handler invoked with `(device, nextName)`.
   */
  set onRename(value: DevicesSectionProps['onRename']) {
    this.onRenameSignal.set(value)
  }

  /** Keep devices revoked during this panel session visible in the list marked "Revoked". */
  get keepRevokedVisible(): boolean {
    return this.keepRevokedVisibleSignal()
  }

  /**
   * Sets whether revoked devices remain visible in the list.
   * @param value - True to keep revoked devices listed.
   */
  set keepRevokedVisible(value: boolean | undefined) {
    this.keepRevokedVisibleSignal.set(Boolean(value))
  }

  /** Reactive translation, read in the injection context. */
  protected readonly i18n = useTranslation()

  /** The translation function for the template. */
  protected t = this.i18n.t

  private readonly http = useHttpClient()

  /** The fetched devices (when `devices` input is omitted). */
  private readonly fetchedDevices = signal<Device[]>([])
  /** Whether the device list is loading. */
  protected readonly loading = signal(true)
  /** The id of the row showing its revoke confirmation. */
  protected readonly confirmingId = signal<string | null>(null)
  /** The id of the device whose revoke request is running. */
  protected readonly revokingId = signal<string | null>(null)
  /** Inline revoke error messages keyed by device id. */
  private readonly revokeErrors = signal<Record<string, string>>({})
  /** Devices revoked during this session (used when `keepRevokedVisible` is set). */
  private readonly revokedDevices = signal<Record<string, Device>>({})
  /** Device currently being renamed in the modal, or null. */
  protected readonly renamingDevice = signal<Device | null>(null)
  /** Draft device name in the rename modal. */
  protected readonly renameValue = signal('')
  /** Whether a rename request is running. */
  protected readonly renaming = signal(false)
  /** Error surfaced inside the rename modal. */
  protected readonly renameError = signal('')

  /** Whether renaming UI is enabled (`allowRename` or `onRename`). */
  protected readonly renameEnabled = computed(() =>
    Boolean(this.allowRenameSignal() || this.onRenameSignal()),
  )

  /** Effective rendered device list, including revoked rows when `keepRevokedVisible` is set. */
  protected readonly listedDevices = computed<Device[]>(() => {
    const controlled = this.controlledDevices()
    const base = controlled !== undefined ? [...controlled] : this.fetchedDevices()
    if (!this.keepRevokedVisibleSignal()) return base
    const revoked = this.revokedDevices()
    return [...base.filter((d) => !revoked[d.id]), ...Object.values(revoked)]
  })

  /** The bonded ClassMap (styling tokens resolve at render time). */
  protected readonly cm: UIClassMap = getClassMap()

  private destroyed = false
  private loadGeneration = 0

  /** Computes the root `<section>` class list. */
  protected rootClass(): string | null {
    return sectionRootClass(this.cm, this.variant ?? 'card', this.className) || null
  }

  /** Resolves the heading id (explicit `headingId` or generated fallback). */
  protected resolvedHeadingId(): string {
    return this.headingId ?? this.section.ids.headingId
  }

  /** Toggles the collapsible section state. */
  protected toggleOpen(): void {
    this.section.toggle(this.onOpenChange, this.openChange)
  }

  /** Resolves the collapsed summary string (explicit `summary` or device count once loaded). */
  protected autoSummary(): string | undefined {
    return this.summary ?? (this.loading() ? undefined : this.deviceCountLabel())
  }

  /** Whether to show the count next to the heading (omitted when collapsible since summary carries it). */
  protected showHeaderCount(): boolean {
    return Boolean(this.showCount) && !this.loading() && !this.collapsible
  }

  /** Whether device rows stack action buttons below the device info (when rename is enabled without a custom row icon). */
  protected stackedActions(): boolean {
    return this.renameEnabled() && !this.renderRowIcon
  }

  /** Shared non-wrapping class list for row action buttons. */
  protected buttonNoWrap(): string {
    return this.cm.cn(this.cm.shrink0, this.cm.whiteSpace('nowrap'))
  }

  /**
   * Returns the display name for a device row (used in per-device aria labels).
   * @param device - The row's device.
   * @returns The device's custom name, falling back to its platform label.
   */
  protected deviceDisplayName(device: Device): string {
    return device.name || device.platform
  }

  /**
   * Formats the pluralized device count label next to the section heading.
   * @returns Localized device count string (for example `'1 device'` or `'2 devices'`).
   */
  protected deviceCountLabel(): string {
    const count = this.listedDevices().length
    return count === 1
      ? this.t('settings.deviceCountOne', undefined, { defaultValue: '1 device' })
      : this.t('settings.deviceCount', { count }, { defaultValue: '{{count}} devices' })
  }

  /**
   * Whether one row shows its revoke confirmation.
   * @param device - The row's device.
   * @returns True when the row is confirming.
   */
  protected isConfirming(device: Device): boolean {
    return this.confirmingId() === device.id
  }

  /**
   * Whether one row's revoke request is running.
   * @param device - The row's device.
   * @returns True when the row is revoking.
   */
  protected isRevoking(device: Device): boolean {
    return this.revokingId() === device.id
  }

  /**
   * Whether one row was revoked during this panel session.
   * @param device - The row's device.
   * @returns True when the row is marked revoked.
   */
  protected isRevoked(device: Device): boolean {
    return Boolean(this.revokedDevices()[device.id])
  }

  /**
   * Reads the inline revoke error for a device row, if any.
   * @param device - The row's device.
   * @returns The error string, or undefined.
   */
  protected revokeError(device: Device): string | undefined {
    return this.revokeErrors()[device.id]
  }

  /**
   * The template context for one row's custom renderer (the way the
   * conformance kit maps a React render function: `$implicit` = the first
   * argument, `a0`… the argument list).
   * @param device - The row's device.
   * @returns The template context.
   */
  protected rowContext(device: Device): Record<string, unknown> {
    return { $implicit: device, a0: device, a1: undefined, a2: undefined }
  }

  /**
   * Loads the devices (React's `load`): GET /api/devices responds with the
   * ARRAY itself (see the device resource's query handler) — response.data IS
   * the rows. Devices endpoint is optional; the section renders empty when
   * unavailable.
   */
  private async load(): Promise<void> {
    if (this.controlledDevices() !== undefined) {
      this.loading.set(false)
      return
    }
    const generation = ++this.loadGeneration
    try {
      const response = await this.http.get<Device[]>('/api/devices')
      if (this.destroyed || generation !== this.loadGeneration) return
      this.fetchedDevices.set(Array.isArray(response.data) ? response.data : [])
    } catch (_error) {
      // Devices endpoint is optional; the section renders empty when unavailable.
    } finally {
      if (!this.destroyed && generation === this.loadGeneration) {
        this.loading.set(false)
      }
    }
  }

  /** Wires teardown, children spacing wrapper, and controlled-devices reactivity. */
  constructor() {
    usePlacement((hasContent) => {
      const wrap = this.childrenWrap?.nativeElement
      if (wrap) setElementPresent(wrap, hasContent(wrap))
    })
    inject(DestroyRef).onDestroy(() => {
      this.destroyed = true
    })
    let firstEffectRun = true
    effect(() => {
      const controlled = this.controlledDevices()
      if (firstEffectRun) {
        firstEffectRun = false
        return
      }
      if (controlled !== undefined) {
        untracked(() => {
          this.loadGeneration++
          this.loading.set(false)
        })
      } else {
        untracked(() => void this.load())
      }
    })
  }

  /** Loads once on mount when `devices` is not controlled (React's mount effect). */
  ngOnInit(): void {
    this.section.init()
    if (this.controlledDevices() !== undefined) {
      this.loading.set(false)
      return
    }
    void this.load()
  }

  /**
   * Signs one device out and reloads (React's `revoke`), surfacing inline errors
   * on failure and retaining revoked rows when `keepRevokedVisible` is enabled.
   * @param device - The device row to revoke.
   */
  protected async revoke(device: Device): Promise<void> {
    this.revokingId.set(device.id)
    if (this.revokeErrors()[device.id]) {
      this.revokeErrors.update((prev) => {
        const next = { ...prev }
        delete next[device.id]
        return next
      })
    }
    try {
      if (this.onRevoke) {
        await this.onRevoke(device)
      } else {
        await this.http.delete(`/api/devices/${device.id}`)
      }
      this.confirmingId.set(null)
      if (this.keepRevokedVisibleSignal()) {
        this.revokedDevices.update((prev) => ({ ...prev, [device.id]: device }))
      }
      await this.load()
    } catch (err) {
      const message =
        serverErrorMessage(err) ??
        this.t('settings.revokeDeviceFailed', undefined, {
          defaultValue: 'Could not revoke device.',
        })
      this.revokeErrors.update((prev) => ({ ...prev, [device.id]: message }))
    } finally {
      this.revokingId.set(null)
    }
  }

  /**
   * Opens the built-in Rename modal for one device.
   * @param device - The device to rename.
   */
  protected openRename(device: Device): void {
    this.renamingDevice.set(device)
    this.renameValue.set(device.name || device.platform)
    this.renameError.set('')
  }

  /** Dismisses the Rename modal and clears any error message. */
  protected closeRename(): void {
    this.renamingDevice.set(null)
    this.renameError.set('')
  }

  /**
   * Submits the Rename modal form via `onRename` or `PATCH /api/devices/:id`.
   * @param event - The native submit event.
   */
  protected async submitRename(event: Event): Promise<void> {
    event.preventDefault()
    const device = this.renamingDevice()
    if (!device || this.renaming()) return
    const nextName = this.renameValue().trim()
    if (!nextName) {
      this.renameError.set(
        this.t(
          'settings.fieldRequired',
          {
            field: this.t('settings.deviceName', undefined, { defaultValue: 'Device name' }),
          },
          { defaultValue: '{{field}} is required.' },
        ),
      )
      return
    }
    if (nextName === device.name) {
      this.renamingDevice.set(null)
      return
    }
    this.renaming.set(true)
    this.renameError.set('')
    try {
      const customRename = this.onRenameSignal()
      if (customRename) {
        await customRename(device, nextName)
      } else {
        await this.http.patch(`/api/devices/${device.id}`, { name: nextName })
      }
      if (this.controlledDevices() === undefined) {
        this.fetchedDevices.update((prev) =>
          prev.map((d) => (d.id === device.id ? { ...d, name: nextName } : d)),
        )
      }
      this.renamingDevice.set(null)
    } catch (err) {
      this.renameError.set(
        serverErrorMessage(err) ??
          this.t('settings.renameDeviceFailed', undefined, {
            defaultValue: 'Could not rename device.',
          }),
      )
    } finally {
      this.renaming.set(false)
    }
  }
}
