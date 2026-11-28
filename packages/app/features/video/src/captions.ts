/**
 * Observe a browser video track for custom caption rendering. In video fullscreen
 * the browser paints the same track, since the custom chrome is outside the
 * fullscreen element.
 * @param video - The HTML video element.
 * @param element - Its captions track element.
 * @param onText - Receives the active caption text.
 * @returns A function to detach the observers and restore the original track mode.
 */
export function watchBrowserCaptions(
  video: HTMLVideoElement,
  element: HTMLTrackElement,
  onText: (text: string) => void,
): () => void {
  const track = element.track
  if (!track) return () => undefined
  const document = video.ownerDocument
  const originalMode = track.mode
  let nativeFullscreen = false

  const update = (): void => {
    const cues = track.activeCues ? Array.from(track.activeCues) : []
    onText(cues.map((cue) => ('text' in cue ? String(cue.text) : '')).join('\n'))
  }
  const syncMode = (): void => {
    track.mode = nativeFullscreen || document.fullscreenElement === video ? 'showing' : 'hidden'
  }
  const enterNativeFullscreen = (): void => {
    nativeFullscreen = true
    syncMode()
  }
  const exitNativeFullscreen = (): void => {
    nativeFullscreen = false
    syncMode()
  }

  syncMode()
  track.addEventListener('cuechange', update)
  document.addEventListener('fullscreenchange', syncMode)
  video.addEventListener('webkitbeginfullscreen', enterNativeFullscreen)
  video.addEventListener('webkitendfullscreen', exitNativeFullscreen)
  update()
  return () => {
    track.removeEventListener('cuechange', update)
    document.removeEventListener('fullscreenchange', syncMode)
    video.removeEventListener('webkitbeginfullscreen', enterNativeFullscreen)
    video.removeEventListener('webkitendfullscreen', exitNativeFullscreen)
    track.mode = originalMode
  }
}
