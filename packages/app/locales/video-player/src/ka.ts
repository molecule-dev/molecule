import type { VideoPlayerTranslations } from './types.js'

/** VideoPlayer translations for ka. */
export const ka: Partial<VideoPlayerTranslations> = {
  'video.pause': 'პაუზა',
  'video.play': 'თამაში',
  'video.seek': 'ძიება',
  'video.mute': 'დადუმება',
  'video.unmute': 'ხმის ჩართვა',
  'video.fullscreen': 'სრული ეკრანი',
  'video.captions': 'სუბტიტრები',
  'video.error.missingProvider':
    'VideoPlayer-ის რენდერამდე setupProviders()-ში დააკავშირეთ ვიდეო პროვაიდერი. Expo-სთვის გამოიყენეთ @molecule/app-video-expo პაკეტი @molecule/app-video-ის setProvider ფუნქციასთან ერთად.',
}
