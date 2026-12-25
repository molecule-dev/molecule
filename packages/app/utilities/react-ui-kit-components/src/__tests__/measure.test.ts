// @vitest-environment jsdom

import { describe, expect, it, vi } from 'vitest'

import { measureElement } from '../elements/measure.js'

describe('measureElement content-start', () => {
  it('skips decorative margin marks and descends through bare wrapper divs to the heading', () => {
    const block = document.createElement('div')
    const mark = document.createElement('span')
    mark.setAttribute('role', 'img')
    mark.setAttribute('aria-label', 'Written with AI')
    mark.setAttribute('data-mol-id', 'margin-notes-mark-b1')
    const wrapper = document.createElement('div')
    const heading = document.createElement('h2')
    heading.textContent = 'Section title'
    wrapper.appendChild(heading)
    block.appendChild(mark)
    block.appendChild(wrapper)

    const rect = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect')
    rect.mockImplementation(function (this: HTMLElement) {
      if (this === heading) return new DOMRect(0, 72, 400, 32)
      if (this === mark) return new DOMRect(-14, 15, 6, 6)
      return new DOMRect(0, 12, 400, 92)
    })

    try {
      let measuredY = -1
      measureElement(
        block,
        (box) => {
          measuredY = box.y
        },
        'content-start',
      )
      expect(measuredY).toBe(72)
    } finally {
      rect.mockRestore()
    }
  })

  it('measures a direct paragraph child unchanged', () => {
    const block = document.createElement('div')
    const p = document.createElement('p')
    p.textContent = 'Lead paragraph'
    block.appendChild(p)

    const rect = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect')
    rect.mockImplementation(function (this: HTMLElement) {
      return this === p ? new DOMRect(0, 36, 400, 24) : new DOMRect(0, 12, 400, 48)
    })

    try {
      let measuredY = -1
      measureElement(
        block,
        (box) => {
          measuredY = box.y
        },
        'content-start',
      )
      expect(measuredY).toBe(36)
    } finally {
      rect.mockRestore()
    }
  })
})
