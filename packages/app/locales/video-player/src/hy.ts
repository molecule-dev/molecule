import type { VideoPlayerTranslations } from './types.js'

/** VideoPlayer translations for hy. */
export const hy: Partial<VideoPlayerTranslations> = {
  'video.pause': 'Դադար',
  'video.play': 'Նվագարկել',
  'video.seek': 'Որոնում',
  'video.mute': 'Լռեցնել',
  'video.unmute': 'Ձայնը միացնել',
  'video.fullscreen': 'Լիաեկրան',
  'video.captions': 'Ենթավերնագրեր',
  'video.error.missingProvider':
    'VideoPlayer-ը ցուցադրելուց առաջ setupProviders()-ում կապեք տեսանյութի մատակարար։ Expo-ի համար օգտագործեք @molecule/app-video-expo-ն @molecule/app-video-ի setProvider ֆունկցիայի հետ։',
}
