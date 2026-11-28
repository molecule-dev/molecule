import type { VideoPlayerTranslations } from './types.js'

/** VideoPlayer translations for am. */
export const am: Partial<VideoPlayerTranslations> = {
  'video.pause': 'ለአፍታ አቁም',
  'video.play': 'ይጫወቱ',
  'video.seek': 'ፈልግ',
  'video.mute': 'ድምፅ አቁም',
  'video.unmute': 'ድምፅ ክፈት',
  'video.fullscreen': 'ሙሉ ስክሪን',
  'video.captions': 'ንዑስ ጽሑፎች',
  'video.error.missingProvider':
    'VideoPlayerን ከማሳየትዎ በፊት የቪዲዮ አቅራቢን በ setupProviders() ያገናኙ። ለ Expo፣ @molecule/app-video-expoን ከ @molecule/app-video የሚመጣውን setProvider ጋር ይጠቀሙ።',
}
