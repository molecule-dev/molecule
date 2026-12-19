// @vitest-environment jsdom
import { render } from '@testing-library/react'
import { expect, it } from 'vitest'

import { setIconSet } from '@molecule/app-icons'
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

it('keeps symmetric padding without inputPadRight/Left and centers the inside label when Select uses align="center"', () => {
  setClassMap(createEchoClassMap())
  setIconSet({ 'chevron-down': { paths: [{ d: 'M6 9l6 6 6-6' }] } })
  const { Select } = createDomKit()
  const view = render(
    <Select
      id="plan"
      label="Plan"
      align="center"
      options={[{ value: 'free', label: 'Free' }]}
      value="free"
    />,
  )
  try {
    const selectEl = view.container.querySelector('select')
    const labelEl = view.container.querySelector('label')
    expect(selectEl?.className).not.toContain('inputPadLeft')
    expect(selectEl?.className).not.toContain('inputPadRight')
    expect(labelEl?.className).not.toContain('inputPadLeft')
    expect(labelEl?.className).not.toContain('inputPadRight')
    expect(labelEl?.className).toContain('textCenter')
  } finally {
    view.unmount()
  }
})
