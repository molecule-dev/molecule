// @vitest-environment node
/** Server-rendered card markup before Svelte runs browser attachments. */
import '@molecule/app-framework-conformance/ui/setup'
import { createRawSnippet } from 'svelte'
import { render } from 'svelte/server'
import { describe, expect, it } from 'vitest'

import InfoCard from '../InfoCard.svelte'

describe('InfoCard on the server', () => {
  it('renders children directly in the styled card', () => {
    const text = render(InfoCard, { props: { children: 'Custom', className: 'extra' } }).body
    expect(text).toContain('extra')
    expect(text).toContain('Custom')
    expect(text).not.toMatch(/<(header|h3|dl|i)\b/)

    const children = createRawSnippet(() => ({ render: () => '<b>Custom</b>' }))
    const snippet = render(InfoCard, { props: { children } }).body
    expect(snippet).toContain('<b>Custom</b>')
    expect(snippet).not.toMatch(/<(header|h3|dl)\b/)
  })
})
