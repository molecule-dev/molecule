import {
  createPlayer,
  type NativeVideoProvider,
  type NativeVideoSession,
  setProvider,
  type VideoPlayer,
} from '@molecule/app-video'

interface Session extends VideoPlayer {
  title: string
}

/**
 * Registers an alternate provider that renders a session-specific title.
 * @param create - Creates the playback session for the view.
 * @returns The device session and its view.
 */
export function openDeviceVideo(
  create: NativeVideoProvider<Session>['createPlayer'],
): Promise<NativeVideoSession> {
  setProvider({
    createPlayer: create,
    View: ({ session }) => session.title,
    getName: () => 'alternate-device-video',
    isLoaded: () => true,
    getSupportedFormats: () => ['video/mp4'],
    supportsHls: () => false,
    supportsDash: () => false,
  })
  return createPlayer({ sources: [] })
}
