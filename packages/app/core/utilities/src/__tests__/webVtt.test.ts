import { expect, it, vi } from 'vitest'

import { activeWebVttText, loadWebVtt } from '../webVtt.js'

it('loads BOM, CRLF, cue IDs, and overlapping cues using end-exclusive intervals', async () => {
  const file =
    '\uFEFFWEBVTT\r\n\r\nNOTE comment\r\n\r\nname\r\n00:01.000 --> 00:03.000 align:start\r\nOne\r\nTwo\r\n\r\n00:02.000 --> 00:04.000\r\nOverlap'
  const fetch = vi.fn().mockResolvedValue(new Response(file))
  const request = new AbortController()
  vi.stubGlobal('fetch', fetch)
  try {
    const cues = await loadWebVtt('captions.vtt', request.signal)
    expect(fetch).toHaveBeenCalledWith('captions.vtt', { signal: request.signal })
    expect(activeWebVttText(cues, 2)).toBe('One\nTwo\nOverlap')
    expect(activeWebVttText(cues, 3)).toBe('Overlap')
    expect(activeWebVttText(cues, 4)).toBe('')
  } finally {
    vi.unstubAllGlobals()
  }
})
