import { describe, expect, it } from 'vitest'

import { createProvider, provider } from '../provider.js'

describe('createProvider', () => {
  it('returns the word-overlap provenance provider', () => {
    const created = createProvider()
    expect(created).toBe(provider)
    const result = created.attribute({
      paragraphs: ['Human paragraph written alone.', 'Assistant drafted this whole sentence.'],
      sessions: [
        {
          format: 'codex',
          harness: 'Codex CLI',
          model: 'gpt-6.2-sol',
          turns: [
            { role: 'user', text: 'Draft sentence.', files: [] },
            { role: 'assistant', text: 'Assistant drafted this whole sentence.', files: [] },
          ],
        },
      ],
    })
    expect(result.paragraphs[0]?.origin).toBe('human')
    expect(result.paragraphs[1]?.origin).toBe('ai')
    expect(result.aiWords).toBe(5)
    expect(result.words).toBe(9)
  })
})
