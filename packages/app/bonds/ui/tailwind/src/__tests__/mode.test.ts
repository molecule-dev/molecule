import '../index.js'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { applyMode, setModeMarker } from '@molecule/app-styling'

describe('the colour mode marker', () => {
  afterEach(() => {
    setModeMarker(null)
  })

  it('is registered when the class map is loaded, and marks the root the way Tailwind apps read the mode', () => {
    const toggle = vi.fn()
    applyMode({ classList: { toggle } }, 'dark')
    expect(toggle.mock.calls).toEqual([
      ['dark', true],
      ['light', false],
    ])
    toggle.mockClear()
    applyMode({ classList: { toggle } }, 'light')
    expect(toggle.mock.calls).toEqual([
      ['dark', false],
      ['light', true],
    ])
  })
})
