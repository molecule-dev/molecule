/**
 * Icon rendering for Angular components — DOM parity with React's
 * `renderIcon` and `Icon`.
 *
 * @module
 */

import { Component, ElementRef, inject, type OnChanges } from '@angular/core'

import { getIcon, type IconData, type IconName } from '@molecule/app-icons'

const SVG_NS = 'http://www.w3.org/2000/svg'

/**
 * The icon data plus the resolved class name, precomputed so the template
 * only binds (recomputing `getIcon` per CD pass would be wasteful and can
 * throw mid-template).
 */
export interface ResolvedIcon {
  /** The bonded icon data. */
  icon: IconData
  /** Class for the `<svg>` (already joined, possibly empty). */
  className: string
  /** Whether the icon carries stroke styling. */
  stroked: boolean
  /** `0 0 20 20` fallback applied when the icon data has no viewBox. */
  viewBox: string
}

/**
 * Resolves an icon from the bonded set, throwing on unknown names exactly
 * like `@molecule/app-icons`'s `getIcon` (an unknown name is a runtime error,
 * not a blank).
 *
 * @param name - The icon name.
 * @param className - The class for the `<svg>` (a `cm.*` token).
 * @returns The resolved icon data.
 */
export function resolveIcon(name: IconName, className?: string): ResolvedIcon {
  const icon = getIcon(name)
  return {
    icon,
    className: className ?? '',
    stroked: !!icon.stroke,
    viewBox: icon.viewBox || '0 0 20 20',
  }
}

/**
 * Internal SVG renderer used by every React-parity component where React
 * renders through `renderIcon` / `Icon`.
 *
 * The component's selector is an attribute on the `<svg>` itself
 * (`<svg mol-icon …>`), so the host IS the svg element and no wrapper
 * element exists. Attribute parity with React's `renderIcon`:
 * `xmlns`, `aria-hidden="true"`, `focusable="false"`, `class`, `viewBox`,
 * `fill` (or the stroke group when the icon is stroked) and `<path>` children.
 * `icon.svg`-backed glyphs inject the bond's raw inner markup (the bond is
 * the trust boundary, exactly as React's `dangerouslySetInnerHTML`).
 */
@Component({
  selector: 'svg[mol-icon]',
  standalone: true,
  inputs: ['data'],
  host: {
    xmlns: 'http://www.w3.org/2000/svg',
    '[attr.aria-hidden]': '"true"',
    '[attr.focusable]': '"false"',
    '[class]': 'data?.className',
    '[attr.viewBox]': 'data?.viewBox',
    '[attr.fill]': 'fill',
    '[attr.stroke]': 'strokeAttrs.stroke',
    '[attr.stroke-width]': 'strokeAttrs.strokeWidth',
    '[attr.stroke-linecap]': 'strokeAttrs.strokeLinecap',
    '[attr.stroke-linejoin]': 'strokeAttrs.strokeLinejoin',
  },
  template: '',
})
export class MolIconSvg implements OnChanges {
  /** The resolved icon data (plain field input, JIT-visible). */
  data?: ResolvedIcon

  /**
   * The fill attribute value, matching React's `renderIcon` (which writes the
   * icon's own fill or `currentColor`, even for a stroked glyph) and React
   * `Icon`'s svg-backed branch (`icon.fill` or `none`).
   * @returns The fill value.
   */
  get fill(): string {
    if (this.data?.icon.svg) return this.data.icon.fill || 'none'
    return this.data?.icon.fill || 'currentColor'
  }

  /**
   * Stroke attribute values (null when the icon is not stroked).
   * @returns The stroke attribute bag.
   */
  get strokeAttrs(): {
    stroke: string | null
    strokeWidth: number | null
    strokeLinecap: string | null
    strokeLinejoin: string | null
  } {
    if (!this.data?.stroked) {
      return { stroke: null, strokeWidth: null, strokeLinecap: null, strokeLinejoin: null }
    }
    const icon = this.data.icon
    return {
      stroke: icon.stroke ?? null,
      strokeWidth: icon.strokeWidth ?? null,
      strokeLinecap: icon.strokeLinecap ?? null,
      strokeLinejoin: icon.strokeLinejoin ?? null,
    }
  }

  /**
   * The paths to render (empty for `icon.svg`-backed glyphs).
   * @returns The path list.
   */
  get paths(): IconData['paths'] {
    return this.data?.icon.svg ? [] : (this.data?.icon.paths ?? [])
  }

  /**
   * Syncs raw `icon.svg` markup or `<path>` children into the svg host whenever
   * `data` changes without destroying Angular view anchors.
   *
   * @param changes - The changed inputs.
   */
  ngOnChanges(changes: { data?: { currentValue?: ResolvedIcon } }): void {
    if (!changes.data) return
    const el = this.host.nativeElement
    const doc = el.ownerDocument
    // Use `textContent = ''` rather than `el.innerHTML = ''`: Domino (Angular SSR)
    // implements `textContent` on SVGElement, whereas `SVGElement.innerHTML` throws NotYetImplemented.
    el.textContent = ''
    const icon = changes.data.currentValue?.icon
    if (!icon) return
    if (icon.svg) {
      // Domino implements `innerHTML` on HTMLElement, not SVGElement.
      const wrapper = doc.createElement('div')
      wrapper.innerHTML = `<svg xmlns="${SVG_NS}">${icon.svg}</svg>`
      const parsed = wrapper.firstElementChild
      if (parsed) {
        for (const child of Array.from(parsed.childNodes)) {
          const clone = child.cloneNode(true)
          el.appendChild(clone)
        }
      }
      return
    }
    for (const p of icon.paths) {
      const path = doc.createElementNS(SVG_NS, 'path')
      path.setAttribute('d', p.d)
      if (p.fill !== undefined) path.setAttribute('fill', p.fill)
      if (p.fillRule !== undefined) path.setAttribute('fill-rule', p.fillRule)
      if (p.clipRule !== undefined) path.setAttribute('clip-rule', p.clipRule)
      if (p.opacity !== undefined) path.setAttribute('opacity', String(p.opacity))
      el.appendChild(path)
    }
  }

  private readonly host: ElementRef<SVGSVGElement> = inject(ElementRef)
}
