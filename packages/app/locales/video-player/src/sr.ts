import type { VideoPlayerTranslations } from './types.js'

/** VideoPlayer translations for sr. */
export const sr: Partial<VideoPlayerTranslations> = {
  'video.pause': 'Пауза',
  'video.play': 'Играј',
  'video.seek': 'Премотавање',
  'video.mute': 'Искључи звук',
  'video.unmute': 'Укључи звук',
  'video.fullscreen': 'Цео екран',
  'video.captions': 'Титлови',
  'video.error.missingProvider':
    'Повежите добављача видеа у setupProviders() пре приказивања компоненте VideoPlayer. За Expo користите @molecule/app-video-expo са setProvider из @molecule/app-video.',
}
