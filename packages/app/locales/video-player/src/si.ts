import type { VideoPlayerTranslations } from './types.js'

/** VideoPlayer translations for si. */
export const si: Partial<VideoPlayerTranslations> = {
  'video.pause': 'විරාමය',
  'video.play': 'සෙල්ලම් කරන්න',
  'video.seek': 'සොයන්න',
  'video.mute': 'නිශ්ශබ්ද කරන්න',
  'video.unmute': 'ශබ්දය සක්‍රීය කරන්න',
  'video.fullscreen': 'පූර්ණ තිරය',
  'video.captions': 'උපසිරැසි',
  'video.error.missingProvider':
    'VideoPlayer විදැහුම් කිරීමට පෙර setupProviders() තුළ වීඩියෝ සැපයුම්කරුවෙකු සම්බන්ධ කරන්න. Expo සඳහා @molecule/app-video වෙතින් setProvider සමඟ @molecule/app-video-expo භාවිත කරන්න.',
}
