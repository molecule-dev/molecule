// @vitest-environment jsdom
/**
 * Unit tests for the Vue `AnnotationPin` / `AnnotationLayer` — a port of
 * `@molecule/app-annotation-pin-react/src/__tests__/AnnotationPin.test.tsx`:
 * the same names and the same assertions, rendered with Vue in jsdom and
 * asserted on the markup the components produce.
 *
 * @module
 */

import { afterEach, describe, expect, it, vi } from 'vitest'

// A ClassMap proxy echoing each accessed member back as its token, so tests
// can assert which cm.* class was applied without a real bond — the same mock
// the React tests use.
vi.mock('@molecule/app-ui', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getClassMap: () => {
    const handler: ProxyHandler<Record<string, unknown>> = {
      get(_t, prop) {
        if (prop === 'cn') {
          return (...cls: unknown[]) =>
            cls
              .flat(Infinity)
              .map((c) => (typeof c === 'function' ? c() : c))
              .filter((c) => typeof c === 'string' && c.length > 0)
              .join(' ')
        }
        const token = String(prop)
        return (..._args: unknown[]) => token
      },
    }
    return new Proxy({}, handler)
  },
}))

import { createApp, defineComponent, h, type VNodeChild } from 'vue'

import { createSimpleI18nProvider, type I18nProvider } from '@molecule/app-i18n'
import { I18nKey } from '@molecule/app-vue'

import { AnnotationLayer } from '../AnnotationLayer.js'
import { AnnotationPin } from '../AnnotationPin.js'
import type { AnnotationLayerProps, AnnotationPinProps, Pin } from '../types.js'

/** The real i18n provider every mount installs. */
const i18nProvider: I18nProvider = createSimpleI18nProvider('en')

afterEach(() => {
  document.body.innerHTML = ''
})

/**
 * Mounts a root render function with the i18n provider installed and returns
 * the host element the tree rendered into.
 *
 * @param root - The root render function.
 * @returns The host element (the mounted tree's parent).
 */
const mount = (root: () => VNodeChild): HTMLElement => {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const app = createApp(defineComponent({ render: root }))
  app.provide(I18nKey, i18nProvider)
  app.mount(host)
  return host
}

/**
 * Mounts an {@link AnnotationPin}.
 *
 * @param props - The pin's props.
 * @param slots - Same-named slots, when the test mounts with slots.
 * @returns The host element.
 */
const renderPin = (
  props: AnnotationPinProps,
  slots?: Record<string, () => VNodeChild[]>,
): HTMLElement => mount(() => h(AnnotationPin, props, slots))

/**
 * Mounts an {@link AnnotationLayer}.
 *
 * @param props - The layer's props.
 * @param children - The layer's default slot.
 * @returns The host element.
 */
const renderLayer = (props: AnnotationLayerProps, children?: VNodeChild[]): HTMLElement =>
  mount(() => h(AnnotationLayer, props, children ? { default: () => children } : undefined))

const samplePins: Pin[] = [
  { id: 'a', position: { x: 0.25, y: 0.25 }, label: 1, note: 'Alpha note' },
  { id: 'b', position: { x: 0.5, y: 0.5 }, label: 2, note: 'Bravo note' },
  { id: 'c', position: { x: 0.75, y: 0.75 }, label: 3 },
]

describe('<AnnotationPin>', () => {
  it('renders a marker button with the supplied label and aria-label', () => {
    const container = renderPin({ position: { x: 0.5, y: 0.5 }, label: 7 })
    const marker = container.querySelector('[data-mol-id="annotation-pin-marker"]') as HTMLElement
    expect(marker.getAttribute('data-mol-id')).toBe('annotation-pin-marker')
    expect(marker.getAttribute('aria-label')).toBe('Annotation pin')
    expect(marker.getAttribute('aria-expanded')).toBe('false')
    expect(container.querySelector('[data-mol-id="annotation-pin-label"]')?.textContent).toBe('7')
  })

  it('positions the wrapper using % when normalised (default)', () => {
    const container = renderPin({ position: { x: 0.4, y: 0.6 }, label: 1 })
    const wrapper = container.querySelector('[data-mol-id="annotation-pin"]') as HTMLElement | null
    expect(wrapper?.style.left).toBe('40%')
    expect(wrapper?.style.top).toBe('60%')
  })

  it('positions the wrapper using px when normalised=false', () => {
    const container = renderPin({ position: { x: 120, y: 80 }, label: 1, normalised: false })
    const wrapper = container.querySelector('[data-mol-id="annotation-pin"]') as HTMLElement | null
    expect(wrapper?.style.left).toBe('120px')
    expect(wrapper?.style.top).toBe('80px')
  })

  it('hides the popup when not selected', () => {
    const container = renderPin({ position: { x: 0.5, y: 0.5 }, label: 1, note: 'hello' })
    expect(container.querySelector('[data-mol-id="annotation-pin-popup"]')).toBeNull()
  })

  it('renders the popup with note body when selected', () => {
    const container = renderPin({
      position: { x: 0.5, y: 0.5 },
      label: 1,
      note: 'hello',
      selected: true,
    })
    const popup = container.querySelector(
      '[data-mol-id="annotation-pin-popup"]',
    ) as HTMLElement | null
    expect(popup).not.toBeNull()
    expect(popup?.getAttribute('aria-label')).toBe('Annotation details')
    expect(popup?.getAttribute('data-popup-side')).toBe('right')
    expect(
      container.querySelector('[data-mol-id="annotation-pin-popup-body"]')?.textContent,
    ).toContain('hello')
    const marker = container.querySelector(
      '[data-mol-id="annotation-pin-marker"]',
    ) as HTMLElement | null
    expect(marker?.getAttribute('aria-expanded')).toBe('true')
  })

  it('renders an empty-state body when selected without a note', () => {
    const container = renderPin({ position: { x: 0.5, y: 0.5 }, label: 1, selected: true })
    expect(
      container.querySelector('[data-mol-id="annotation-pin-popup-empty"]')?.textContent,
    ).toContain('No notes')
  })

  it('uses the popupSide prop on the popup data attribute', () => {
    const container = renderPin({
      position: { x: 0.5, y: 0.5 },
      label: 1,
      note: 'x',
      selected: true,
      popupSide: 'top',
    })
    const popup = container.querySelector(
      '[data-mol-id="annotation-pin-popup"]',
    ) as HTMLElement | null
    expect(popup?.getAttribute('data-popup-side')).toBe('top')
  })

  it('fires onClick when the marker is clicked', () => {
    const onClick = vi.fn()
    const container = renderPin({ position: { x: 0.5, y: 0.5 }, label: 1, onClick })
    const marker = container.querySelector('[data-mol-id="annotation-pin-marker"]') as HTMLElement
    marker.click()
    expect(onClick).toHaveBeenCalledTimes(1)
  })
})

describe('<AnnotationLayer>', () => {
  it('wraps children and renders one pin per entry', () => {
    const container = renderLayer({ pins: samplePins }, [
      h('img', { src: '/x.png', alt: '', 'data-mol-id': 'surface-img' }),
    ])
    expect(container.querySelector('[data-mol-id="surface-img"]')).not.toBeNull()
    const pinNodes = container.querySelectorAll('[data-mol-id="annotation-pin"]')
    expect(pinNodes.length).toBe(3)
  })

  it('renders the popup only for the active pin', () => {
    const container = renderLayer({ pins: samplePins, activePinId: 'b' })
    const popups = container.querySelectorAll('[data-mol-id="annotation-pin-popup"]')
    expect(popups.length).toBe(1)
    expect(popups[0]!.textContent).toContain('Bravo note')
  })

  it('fires onPinClick(id) when a pin marker is clicked', () => {
    const onPinClick = vi.fn()
    const container = renderLayer({ pins: samplePins, onPinClick })
    const markers = container.querySelectorAll('[data-mol-id="annotation-pin-marker"]')
    ;(markers[1] as HTMLElement).click()
    expect(onPinClick).toHaveBeenCalledTimes(1)
    expect(onPinClick).toHaveBeenCalledWith('b')
  })

  it('does not fire onSurfaceClick when a pin marker is clicked', () => {
    const onPinClick = vi.fn()
    const onSurfaceClick = vi.fn()
    const container = renderLayer({ pins: samplePins, onPinClick, onSurfaceClick })
    const markers = container.querySelectorAll('[data-mol-id="annotation-pin-marker"]')
    ;(markers[0] as HTMLElement).click()
    expect(onPinClick).toHaveBeenCalledTimes(1)
    expect(onSurfaceClick).not.toHaveBeenCalled()
  })

  it('renders the add-pin surface button before children when onSurfaceClick is set', () => {
    const container = renderLayer({ pins: [], onSurfaceClick: vi.fn() }, [
      h('img', { src: '/x.png', alt: '', 'data-mol-id': 'surface-img' }),
    ])
    const addPin = container.querySelector(
      '[data-mol-id="annotation-layer-add-pin"]',
    ) as HTMLButtonElement | null
    const surface = container.querySelector('[data-mol-id="surface-img"]')
    expect(addPin).not.toBeNull()
    expect(surface).not.toBeNull()
    expect(addPin!.getAttribute('aria-label')).toBe('Add annotation pin')
    expect(addPin!.getAttribute('role')).toBeNull() // a native button — keyboard reachable by default
    expect(addPin!.compareDocumentPosition(surface!)).toBe(Node.DOCUMENT_POSITION_FOLLOWING)
  })

  it('does not render the add-pin button (a dead tab stop) without onSurfaceClick', () => {
    const container = renderLayer({ pins: [] })
    expect(container.querySelector('[data-mol-id="annotation-layer-add-pin"]')).toBeNull()
  })

  /**
   * Stub the add-pin button's box (jsdom default getBoundingClientRect
   * returns 0×0) for a realistic test of the coordinate maths. The
   * button covers the layer, so this is the layer's box.
   *
   * @param container - Rendered container.
   * @param rect - Box to return.
   * @returns The add-pin button element.
   */
  function stubAddPinButton(container: HTMLElement, rect: DOMRect): HTMLElement {
    const addPin = container.querySelector(
      '[data-mol-id="annotation-layer-add-pin"]',
    ) as HTMLElement
    addPin.getBoundingClientRect = (() => rect) as () => DOMRect
    return addPin
  }

  it('fires onSurfaceClick with normalised coordinates when the surface is clicked', () => {
    const onSurfaceClick = vi.fn()
    const container = renderLayer({ pins: [], onSurfaceClick })
    const addPin = stubAddPinButton(container, {
      left: 0,
      top: 0,
      width: 200,
      height: 100,
    } as DOMRect)
    // detail: 1 — a pointer-initiated click.
    addPin.dispatchEvent(
      new MouseEvent('click', {
        bubbles: true,
        cancelable: true,
        clientX: 50,
        clientY: 25,
        detail: 1,
      }),
    )
    expect(onSurfaceClick).toHaveBeenCalledTimes(1)
    expect(onSurfaceClick).toHaveBeenCalledWith({ x: 0.25, y: 0.25 })
  })

  it('fires onSurfaceClick with raw px when normalised=false', () => {
    const onSurfaceClick = vi.fn()
    const container = renderLayer({ pins: [], onSurfaceClick, normalised: false })
    const addPin = stubAddPinButton(container, {
      left: 10,
      top: 5,
      width: 200,
      height: 100,
    } as DOMRect)
    addPin.dispatchEvent(
      new MouseEvent('click', {
        bubbles: true,
        cancelable: true,
        clientX: 60,
        clientY: 25,
        detail: 1,
      }),
    )
    expect(onSurfaceClick).toHaveBeenCalledWith({ x: 50, y: 20 })
  })

  it('places a pin at the surface centre on keyboard activation (Enter/Space → detail 0)', () => {
    const onSurfaceClick = vi.fn()
    const container = renderLayer({ pins: [], onSurfaceClick })
    const addPin = stubAddPinButton(container, {
      left: 0,
      top: 0,
      width: 200,
      height: 100,
    } as DOMRect)
    // jsdom does not implement native button activation, so it cannot
    // synthesize the Enter/Space keydown → click pair. Browsers deliver
    // that click with `detail === 0` and no coordinates — fire exactly
    // that event to exercise the keyboard branch.
    addPin.click()
    expect(onSurfaceClick).toHaveBeenCalledTimes(1)
    expect(onSurfaceClick).toHaveBeenCalledWith({ x: 0.5, y: 0.5 })
  })

  it('places a keyboard-activated pin at the centre in raw px when normalised=false', () => {
    const onSurfaceClick = vi.fn()
    const container = renderLayer({ pins: [], onSurfaceClick, normalised: false })
    const addPin = stubAddPinButton(container, {
      left: 10,
      top: 5,
      width: 200,
      height: 100,
    } as DOMRect)
    addPin.click()
    expect(onSurfaceClick).toHaveBeenCalledWith({ x: 100, y: 50 })
  })

  it('does not fire onSurfaceClick if the click target is inside a pin (e.g. via popup)', () => {
    const onSurfaceClick = vi.fn()
    const container = renderLayer({ pins: samplePins, activePinId: 'a', onSurfaceClick })
    const popup = container.querySelector('[data-mol-id="annotation-pin-popup"]') as HTMLElement
    popup.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }))
    expect(onSurfaceClick).not.toHaveBeenCalled()
  })

  it('forwards normalised=false to child pins (positions in px)', () => {
    const container = renderLayer({
      pins: [{ id: 'p', position: { x: 30, y: 40 } }],
      normalised: false,
    })
    const pin = container.querySelector('[data-mol-id="annotation-pin"]') as HTMLElement | null
    expect(pin?.style.left).toBe('30px')
    expect(pin?.style.top).toBe('40px')
  })

  it('uses translated region aria-label', () => {
    const container = renderLayer({ pins: [] })
    const layer = container.querySelector('[data-mol-id="annotation-layer"]')
    expect(layer?.getAttribute('aria-label')).toBe('Annotation layer')
  })
})
