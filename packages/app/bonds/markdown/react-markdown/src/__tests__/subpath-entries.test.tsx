// @vitest-environment jsdom
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import * as React from 'react'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it } from 'vitest'

import { MarkdownContent as DirectMarkdownContent } from '../component.js'
import { MarkdownContent as LazyMarkdownContent } from '../lazy.js'

const __dirname = dirname(fileURLToPath(import.meta.url))
;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

describe('markdown subpath entries', () => {
  let host: HTMLDivElement | null = null

  afterEach(() => {
    host?.remove()
    host = null
  })

  it('./component renders safe React elements and never imports react-dom/server', () => {
    const componentSource = readFileSync(join(__dirname, '..', 'component.tsx'), 'utf8')
    const helpersSource = readFileSync(join(__dirname, '..', 'helpers.tsx'), 'utf8')
    expect(componentSource).not.toContain('react-dom/server')
    expect(helpersSource).not.toContain('react-dom/server')

    host = document.createElement('div')
    document.body.appendChild(host)
    const root = createRoot(host)
    act(() => {
      root.render(
        React.createElement(DirectMarkdownContent, {
          markdown: '## Title\n\nSafe **bold** [link](javascript:alert(1))',
        }),
      )
    })
    expect(host.querySelector('h2')?.textContent).toBe('Title')
    expect(host.querySelector('strong')?.textContent).toBe('bold')
    expect(host.querySelector('a')?.getAttribute('href') ?? '').not.toContain('javascript:')
    act(() => root.unmount())
  })

  it('./lazy dynamically loads and renders MarkdownContent inside Suspense', async () => {
    host = document.createElement('div')
    document.body.appendChild(host)
    const root = createRoot(host)
    await act(async () => {
      root.render(
        React.createElement(LazyMarkdownContent, {
          markdown: 'Hello *lazy* world',
          fallback: React.createElement('span', null, 'loading'),
        }),
      )
      await new Promise((resolve) => setTimeout(resolve, 20))
    })
    expect(host.querySelector('em')?.textContent).toBe('lazy')
    expect(host.textContent).toContain('Hello lazy world')
    act(() => root.unmount())
  })
})
