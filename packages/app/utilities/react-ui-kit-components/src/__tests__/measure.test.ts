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

  it('measures the block itself when plain text precedes a hidden mobile pin', () => {
    const block = document.createElement('div')
    block.appendChild(document.createTextNode('Plain text content'))
    const pinWrap = document.createElement('span')
    const pin = document.createElement('button')
    pin.setAttribute('data-mol-id', 'margin-notes-pin-b0')
    pinWrap.appendChild(pin)
    block.appendChild(pinWrap)

    const rect = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect')
    rect.mockImplementation(function (this: HTMLElement) {
      if (this === pin || this === pinWrap) return new DOMRect(0, 0, 0, 0)
      return new DOMRect(0, 48, 400, 24)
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
      expect(measuredY).toBe(48)
    } finally {
      rect.mockRestore()
    }
  })

  it('descends into a leading visible element even when trailing direct text follows', () => {
    const block = document.createElement('div')
    const wrapper = document.createElement('div')
    const p = document.createElement('p')
    p.textContent = 'Lead'
    wrapper.appendChild(p)
    wrapper.appendChild(document.createTextNode(' trailing text'))
    block.appendChild(wrapper)

    const rect = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect')
    rect.mockImplementation(function (this: HTMLElement) {
      if (this === p) return new DOMRect(0, 205, 400, 24)
      return new DOMRect(0, 170, 400, 60)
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
      expect(measuredY).toBe(205)
    } finally {
      rect.mockRestore()
    }
  })

  it('stops on leading direct text before a later child element', () => {
    const block = document.createElement('div')
    const wrapper = document.createElement('div')
    wrapper.appendChild(document.createTextNode('Leading text '))
    const p = document.createElement('p')
    p.textContent = 'Second'
    wrapper.appendChild(p)
    block.appendChild(wrapper)

    const rect = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect')
    rect.mockImplementation(function (this: HTMLElement) {
      if (this === p) return new DOMRect(0, 205, 400, 24)
      return new DOMRect(0, 170, 400, 60)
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
      expect(measuredY).toBe(170)
    } finally {
      rect.mockRestore()
    }
  })

  it('skips visibility:hidden children when locating content start', () => {
    const block = document.createElement('div')
    const ghost = document.createElement('span')
    ghost.style.visibility = 'hidden'
    ghost.textContent = 'Ghost'
    const p = document.createElement('p')
    p.textContent = 'Visible'
    block.appendChild(ghost)
    block.appendChild(p)

    const rect = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect')
    rect.mockImplementation(function (this: HTMLElement) {
      if (this === p) return new DOMRect(0, 205, 400, 24)
      return new DOMRect(0, 0, 400, 24)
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
      expect(measuredY).toBe(205)
    } finally {
      rect.mockRestore()
    }
  })

  it('skips nested pin-only wrappers and hidden-only wrappers when locating content start', () => {
    const block = document.createElement('div')
    const pinOuter = document.createElement('div')
    let pinCur: HTMLElement = pinOuter
    for (let i = 0; i < 6; i++) {
      const next = document.createElement('div')
      pinCur.appendChild(next)
      pinCur = next
    }
    const pinBtn = document.createElement('button')
    pinBtn.setAttribute('data-mol-id', 'margin-notes-pin-b0')
    pinCur.appendChild(pinBtn)

    const hiddenWrap = document.createElement('div')
    const hiddenSpan = document.createElement('span')
    hiddenSpan.hidden = true
    hiddenSpan.textContent = 'Hidden'
    hiddenWrap.appendChild(hiddenSpan)

    const visHiddenWrap = document.createElement('div')
    const visHiddenSpan = document.createElement('span')
    visHiddenSpan.style.visibility = 'hidden'
    visHiddenSpan.textContent = 'Invisible'
    visHiddenWrap.appendChild(visHiddenSpan)

    const p = document.createElement('p')
    p.textContent = 'Visible'

    block.appendChild(pinOuter)
    block.appendChild(hiddenWrap)
    block.appendChild(visHiddenWrap)
    block.appendChild(p)

    const rect = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect')
    rect.mockImplementation(function (this: HTMLElement) {
      if (this === p) return new DOMRect(0, 105, 400, 24)
      return new DOMRect(0, 0, 400, 24)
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
      expect(measuredY).toBe(105)
    } finally {
      rect.mockRestore()
    }
  })
})
