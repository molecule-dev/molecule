import { describe, expect, it } from 'vitest'

import { getButtonLayoutStyle, getLayoutStyle } from '../layout.js'

describe('getLayoutStyle', () => {
  it('returns no overrides for the horizontal default', () => {
    expect(getLayoutStyle('horizontal', 3)).toEqual({})
  })

  it('switches flex-direction to column for vertical', () => {
    // Solid's style runtime applies kebab-case keys verbatim.
    expect(getLayoutStyle('vertical', 4)).toEqual({
      'flex-direction': 'column',
      'flex-wrap': 'nowrap',
    })
  })

  it('renders an N-column grid up to 4 columns when count <= 4', () => {
    expect(getLayoutStyle('grid', 1)).toMatchObject({
      display: 'grid',
      'grid-template-columns': 'repeat(1, minmax(0, 1fr))',
    })
    expect(getLayoutStyle('grid', 4)).toMatchObject({
      display: 'grid',
      'grid-template-columns': 'repeat(4, minmax(0, 1fr))',
    })
  })

  it('caps icon-only grids at 4 columns for >4 providers (2x4 for 8)', () => {
    expect(getLayoutStyle('grid', 5)).toMatchObject({
      display: 'grid',
      'grid-template-columns': 'repeat(4, minmax(0, 1fr))',
    })
    expect(getLayoutStyle('grid', 8)).toMatchObject({
      display: 'grid',
      'grid-template-columns': 'repeat(4, minmax(0, 1fr))',
    })
  })

  it('caps labeled grids at 2 columns so text fits', () => {
    expect(getLayoutStyle('grid', 5, { showLabels: true })).toMatchObject({
      display: 'grid',
      'grid-template-columns': 'repeat(2, minmax(0, 1fr))',
    })
    expect(getLayoutStyle('grid', 8, { showLabels: true })).toMatchObject({
      display: 'grid',
      'grid-template-columns': 'repeat(2, minmax(0, 1fr))',
    })
  })

  it('honours an explicit columns override', () => {
    expect(getLayoutStyle('grid', 8, { columns: 3 })).toMatchObject({
      display: 'grid',
      'grid-template-columns': 'repeat(3, minmax(0, 1fr))',
    })
  })

  it('wraps horizontal overflow past 4 providers into a uniform grid', () => {
    expect(getLayoutStyle('horizontal', 4)).toEqual({})
    expect(getLayoutStyle('horizontal', 8)).toMatchObject({
      display: 'grid',
      'grid-template-columns': 'repeat(4, minmax(0, 1fr))',
    })
    expect(getLayoutStyle('horizontal', 8, { showLabels: true })).toMatchObject({
      display: 'grid',
      'grid-template-columns': 'repeat(2, minmax(0, 1fr))',
    })
  })
})

describe('getButtonLayoutStyle', () => {
  it('stretches each button to 100% in vertical mode', () => {
    expect(getButtonLayoutStyle('vertical')).toEqual({ width: '100%' })
  })

  it('returns no overrides for horizontal or grid', () => {
    expect(getButtonLayoutStyle('horizontal')).toEqual({})
    expect(getButtonLayoutStyle('grid')).toEqual({})
  })
})
