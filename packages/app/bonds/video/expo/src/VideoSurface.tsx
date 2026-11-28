import { VideoView } from 'expo-video'
import { type ComponentPropsWithRef, type JSX, useSyncExternalStore } from 'react'
import { Image, Modal, StatusBar, StyleSheet, View } from 'react-native'

/** Mutable presentation settings for one mounted video surface. */
export interface Presentation {
  poster?: string
  controls: boolean
  fullscreen: boolean
}

/**
 * Renders the Expo view inside a sized parent, with a poster until the video paints.
 * @param props - View bindings and the presentation settings store.
 * @returns The player surface.
 */
export function VideoSurface({
  bindings,
  subscribe,
  snapshot,
  closeFullscreen,
}: {
  bindings: ComponentPropsWithRef<typeof VideoView>
  subscribe: (update: () => void) => () => void
  snapshot: () => Presentation
  closeFullscreen: () => void
}): JSX.Element {
  const { poster, controls, fullscreen } = useSyncExternalStore(subscribe, snapshot, snapshot)
  const content = (
    <View style={StyleSheet.absoluteFill}>
      <VideoView {...bindings} nativeControls={controls} style={StyleSheet.absoluteFill} />
      {poster && (
        <View style={StyleSheet.absoluteFill} pointerEvents="none">
          <Image
            accessible={false}
            source={{ uri: poster }}
            resizeMode="contain"
            style={StyleSheet.absoluteFill}
          />
        </View>
      )}
    </View>
  )
  if (!fullscreen) return content
  return (
    <Modal visible onRequestClose={closeFullscreen} statusBarTranslucent navigationBarTranslucent>
      <StatusBar hidden />
      {content}
    </Modal>
  )
}
