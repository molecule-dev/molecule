import { useEffect, useState } from 'react'

import { getLogger } from '@molecule/app-logger'
import { activeWebVttText, loadWebVtt, type WebVttCue } from '@molecule/app-utilities'

/**
 * Loads the captions track on native and returns the cues active at the current time.
 *
 * @param url - URL of a WebVTT track.
 * @param current - Elapsed playback time in seconds.
 * @returns Cue text, or an empty string if no cue is active.
 */
export function useCaption(url: string | undefined, current: number): string {
  const [track, setTrack] = useState<{ url: string; cues: WebVttCue[] } | null>(null)

  useEffect(() => {
    if (!url) return
    const request = new AbortController()
    void loadWebVtt(url, request.signal)
      .then((cues) => {
        if (!request.signal.aborted) setTrack({ url, cues })
      })
      .catch((error: unknown) => {
        if (!request.signal.aborted) getLogger().warn('Could not load audio captions.', { error })
      })
    return () => request.abort()
  }, [url])

  return track?.url === url && track ? activeWebVttText(track.cues, current) : ''
}
