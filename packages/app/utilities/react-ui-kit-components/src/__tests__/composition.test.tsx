// @vitest-environment jsdom
import { render } from '@testing-library/react'
import { expect, it } from 'vitest'

import { createEchoClassMap, setClassMap } from '@molecule/app-ui'

import { createDomKit } from '../dom.js'

it('preserves the mounted tab and its original markup as custom content changes', () => {
  setClassMap(createEchoClassMap())
  const { Tabs } = createDomKit()
  const items = [{ value: 'files', label: 'Files', content: 'File list' }]
  const view = render(<Tabs items={items} className="file-browser" />)
  try {
    const original = view.container.innerHTML
    const panel = view.getByRole('tabpanel')
    view.rerender(
      <Tabs items={items} className="file-browser">
        <button type="button">Upload</button>
      </Tabs>,
    )
    const upload = view.getByRole('button', { name: 'Upload' })
    expect(panel.nextElementSibling).toBe(upload)
    expect(upload.parentElement?.classList.contains('file-browser')).toBe(true)
    view.rerender(<Tabs items={items} className="file-browser" />)
    expect(view.getByRole('tabpanel')).toBe(panel)
    expect(view.container.innerHTML).toBe(original)
  } finally {
    view.unmount()
  }
})
