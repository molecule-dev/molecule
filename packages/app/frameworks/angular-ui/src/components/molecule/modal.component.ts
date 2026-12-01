/**
 * Angular Modal UI component with UIClassMap-driven styling.
 *
 * @module
 */

import { isPlatformBrowser } from '@angular/common'
import {
  type AfterViewChecked,
  ChangeDetectionStrategy,
  Component,
  type ElementRef,
  EventEmitter,
  inject,
  Input,
  type OnDestroy,
  Output,
  PLATFORM_ID,
  ViewChild,
} from '@angular/core'
import { DomSanitizer, type SafeHtml } from '@angular/platform-browser'

import { useTranslation } from '@molecule/app-angular'
import { OverlayLayer } from '@molecule/app-overlay-dom'
import type { ModalSize, UIClassMap } from '@molecule/app-ui'
import { getClassMap } from '@molecule/app-ui'

import { getIconSvg } from '../../utilities/icon-markup.js'
import { nextInstanceId } from '../../utilities/ids.js'

/**
 * Get the inline style for the modal centering wrapper. `dialogWrapper` has
 * no dedicated ClassMap resolver option (it's a fixed token, not a
 * `{ centered }`-parameterized one), so a top-anchored (non-centered) layout
 * is expressed via the one inline-style exception the workspace styling rule
 * allows for values ClassMap genuinely cannot express.
 *
 * A standalone function (rather than a class member) so it's unit-testable
 * without constructing `MoleculeModal` — the class can't be `new`'d outside
 * an Angular injection context (`sanitizer = inject(DomSanitizer)` runs at
 * field-initializer time).
 * @param centered - Whether the modal is vertically centered.
 * @returns An inline style object, or `undefined` when centered.
 */
export function getModalWrapperStyle(centered: boolean): Record<string, string> | undefined {
  return centered ? undefined : { alignItems: 'flex-start' }
}

/**
 * Angular Modal UI component with UIClassMap-driven styling.
 *
 * `centered` (default `true`) vertically centers the dialog; `centered:
 * false` top-anchors it instead, via `getModalWrapperStyle()`.
 */
@Component({
  selector: 'mol-modal',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    @if (open) {
      <!-- Overlay background -->
      <div [class]="overlayClass" aria-hidden="true"></div>

      <!-- Centering wrapper -->
      <div [class]="wrapperClass" [style]="wrapperStyle" (click)="onOverlayClick($event)">
        <!-- Content -->
        <div
          #dialog
          role="dialog"
          tabindex="-1"
          aria-modal="true"
          [attr.aria-labelledby]="title ? titleId : null"
          [class]="contentClasses"
          [style]="style"
          [attr.data-testid]="testId"
          (click)="$event.stopPropagation()"
        >
          @if (title || showCloseButton) {
            <div [class]="headerClass">
              @if (title) {
                <h2 [id]="titleId" [class]="titleClass">{{ title }}</h2>
              } @else if (showCloseButton) {
                <div></div>
              }
              @if (showCloseButton) {
                <button
                  type="button"
                  (click)="close.emit()"
                  [class]="closeClass"
                  [attr.aria-label]="closeAriaLabel"
                >
                  <span [innerHTML]="closeIconSvg"></span>
                </button>
              }
            </div>
          }

          <div [class]="bodyClass">
            <ng-content></ng-content>
          </div>

          @if (hasFooter) {
            <div [class]="footerClass">
              <ng-content select="[modal-footer]"></ng-content>
            </div>
          }
        </div>
      </div>
    }
  `,
})
/**
 * Molecule Modal class.
 * @deprecated Use the React-named component `Modal` instead.
 */
export class MoleculeModal implements AfterViewChecked, OnDestroy {
  @Input() open = false
  @Input() title?: string
  @Input() size: ModalSize = 'md'
  @Input() showCloseButton = true
  @Input() closeLabel?: string
  @Input() closeOnOverlayClick = true
  @Input() closeOnEscape = true
  @Input() centered = true
  @Input() preventScroll = true
  @Input() hasFooter = false
  @Input() className?: string
  @Input() style?: Record<string, string>
  @Input() testId?: string

  @Output() close = new EventEmitter<void>()

  /**
   * Reactive translation, read in the injection context. Its `t` reads the
   * locale, so the view re-renders the text on a locale switch (the static `t`
   * does not).
   */
  private readonly i18n = useTranslation()

  /**
   * Retrieves the current UI class map.
   * @returns The UIClassMap instance for styling.
   */
  get cm(): UIClassMap {
    return getClassMap()
  }

  /**
   * Computes the accessible close button label.
   * @returns The localized aria-label for the close button.
   */
  get closeAriaLabel(): string {
    return this.closeLabel || this.i18n.t('ui.modal.close', undefined, { defaultValue: 'Close' })
  }

  /** Unique heading for this dialog. */
  readonly titleId = nextInstanceId()
  @ViewChild('dialog') private dialog?: ElementRef<HTMLDivElement>
  private readonly browser = isPlatformBrowser(inject(PLATFORM_ID))
  private readonly layer = new OverlayLayer()

  /**
   * Retrieves the CSS class for the modal wrapper.
   * @returns The wrapper class name string.
   */
  get wrapperClass(): string {
    return this.cm.dialogWrapper
  }

  /**
   * Retrieves the inline style for the modal centering wrapper.
   * @returns An inline style object, or `undefined` when centered.
   */
  get wrapperStyle(): Record<string, string> | undefined {
    return getModalWrapperStyle(this.centered)
  }

  /**
   * Retrieves the CSS class for the modal body.
   * @returns The body class name string.
   */
  get bodyClass(): string {
    return this.cm.dialogBody
  }

  /**
   * Retrieves the CSS class for the modal overlay.
   * @returns The overlay class name string.
   */
  get overlayClass(): string {
    return this.cm.dialogOverlay
  }

  /**
   * Retrieves the CSS class for the modal header.
   * @returns The header class name string.
   */
  get headerClass(): string {
    return this.cm.dialogHeader
  }

  /**
   * Retrieves the CSS class for the modal footer.
   * @returns The footer class name string.
   */
  get footerClass(): string {
    return this.cm.dialogFooter
  }

  /**
   * Retrieves the CSS class for the modal title.
   * @returns The title class name string.
   */
  get titleClass(): string {
    return this.cm.dialogTitle
  }

  /**
   * Retrieves the CSS class for the close button.
   * @returns The close button class name string.
   */
  get closeClass(): string {
    return this.cm.dialogClose
  }

  private sanitizer = inject(DomSanitizer)

  /**
   * Generates the SVG markup for the close button icon.
   * @returns The sanitized SVG for the close icon.
   */
  get closeIconSvg(): SafeHtml {
    return this.sanitizer.bypassSecurityTrustHtml(getIconSvg('x-mark', this.cm.iconMd))
  }

  /**
   * Computes the combined CSS classes for the modal content.
   * @returns The modal content class name string.
   */
  get contentClasses(): string {
    return this.cm.cn(this.cm.modal({ size: this.size }), this.className)
  }

  /** Registers the rendered dialog with the document's shared focus and dismissal stack. */
  ngAfterViewChecked(): void {
    if (!this.browser || !this.dialog) {
      this.layer.release()
      return
    }
    this.layer.sync({
      open: this.open,
      kind: 'modal',
      surface: { current: this.dialog.nativeElement },
      dismissKey: this.closeOnEscape,
      dismissBackdrop: this.closeOnOverlayClick,
      focus: { trap: true, restore: 'opener' },
      lockScroll: this.preventScroll,
      onDismiss: () => this.close.emit(),
    })
  }

  /**
   * Cleans up event listeners and body scroll on component destruction.
   */
  ngOnDestroy(): void {
    this.layer.release()
  }

  /**
   * Handles overlay click to close the modal.
   * @param event - The mouse event from the overlay click.
   */
  onOverlayClick(event: MouseEvent): void {
    if (event.target === event.currentTarget) this.layer.dismissBackdrop()
  }
}
