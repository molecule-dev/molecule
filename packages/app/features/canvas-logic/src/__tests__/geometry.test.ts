import { describe, expect, it } from 'vitest'

import {
  type CanvasHitRegion,
  type CanvasHitShape,
  canvasPathData,
  hitTestCanvas,
  horizontalBezierPath,
} from '../geometry.js'
import {
  canvasToScreen,
  panViewport,
  screenToCanvas,
  screenTranslationToViewport,
  zoomFlowViewport,
  zoomViewport,
} from '../viewport.js'

describe('canvas viewport', () => {
  it('converts once at a nonzero origin and pans in screen pixels', () => {
    const viewport = { x: 40, y: -20, zoom: 2 }
    expect(screenToCanvas({ x: 140, y: 120 }, viewport)).toEqual({ x: 110, y: 40 })
    expect(canvasToScreen({ x: 110, y: 40 }, viewport)).toEqual({ x: 140, y: 120 })
    expect(panViewport(viewport, { x: 12, y: -16 })).toEqual({ x: 34, y: -12, zoom: 2 })
  })

  it('anchors a moving pinch at the effective clamped scale', () => {
    const previous = { x: 40, y: -20, zoom: 2 }
    const next = zoomViewport(previous, 4, { x: 80, y: 120 }, { x: 160, y: 40 }, { maxZoom: 4 })
    expect(next).toEqual({ x: 40, y: 30, zoom: 4 })
    expect(canvasToScreen({ x: 80, y: 40 }, next)).toEqual({ x: 160, y: 40 })
  })

  it('preserves the Flow translation and exponential wheel curve at both scale limits', () => {
    const translation = { x: -80, y: 40, zoom: 2 }
    const at = { x: 80, y: 120 }
    expect(screenTranslationToViewport(translation)).toEqual({ x: 40, y: -20, zoom: 2 })
    const wheel = (deltaY: number) => zoomFlowViewport(translation, { kind: 'wheel', at, deltaY })
    expect(wheel(300).zoom).toBeCloseTo(1.481636441, 9)
    expect(wheel(-1e6)).toEqual({ x: -240, y: -40, zoom: 4 })
    expect(wheel(1e6)).toEqual({ x: 64, y: 112, zoom: 0.2 })
  })
})

describe('painted hit regions', () => {
  it('hits the cubic stroke after inverting its group and honors the separate hit width', () => {
    const path = horizontalBezierPath({ x: 0, y: 0 }, { x: 100, y: 100 }, 40)
    expect(canvasPathData(path)).toBe('M 0 0 C 50 0, 50 100, 100 100')
    const edge: CanvasHitRegion<string> = {
      kind: 'edge',
      key: 'branch',
      value: 'branch',
      shape: { kind: 'path', path, width: 14 },
      transform: { a: 0, b: 2, c: -2, d: 0, e: 300, f: 90 },
    }
    // At t=.25 the path is (29.6875,15.625); (30,10) is inside the hit
    // stroke and away from both the visible stroke and the endpoint chord.
    const hit = { x: 280, y: 150 }
    expect(hitTestCanvas(hit, [edge])).toBe('branch')
    expect(hitTestCanvas({ x: 300, y: 290 }, [edge])).toBeUndefined()
    expect(
      hitTestCanvas(hit, [{ ...edge, shape: { kind: 'path', path, width: 1.5 } }]),
    ).toBeUndefined()
  })

  it('promotes a grip above its own node without jumping an overlapping node', () => {
    const shape: CanvasHitShape = { kind: 'rect', x: 10, y: 10, width: 20, height: 20 }
    const regions: CanvasHitRegion<string>[] = [
      { kind: 'resize', key: 'grip', ownerKey: 'a', value: 'resize a', shape },
      { kind: 'node', key: 'a', value: 'move a', shape },
    ]
    const contact = { x: 20, y: 20 }
    expect(hitTestCanvas(contact, regions)).toBe('resize a')
    expect(
      hitTestCanvas(contact, [...regions, { kind: 'node', key: 'b', value: 'move b', shape }]),
    ).toBe('move b')
  })
})
