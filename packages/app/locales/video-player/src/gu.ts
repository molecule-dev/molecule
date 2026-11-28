import type { VideoPlayerTranslations } from './types.js'

/** VideoPlayer translations for gu. */
export const gu: Partial<VideoPlayerTranslations> = {
  'video.pause': 'થોભો',
  'video.play': 'રમો',
  'video.seek': 'શોધો',
  'video.mute': 'મ્યૂટ કરો',
  'video.unmute': 'અનમ્યૂટ કરો',
  'video.fullscreen': 'પૂર્ણ સ્ક્રીન',
  'video.captions': 'ઉપશીર્ષકો',
  'video.error.missingProvider':
    'VideoPlayer રેન્ડર કરતાં પહેલાં setupProviders() માં વિડિયો પ્રદાતાને જોડો. Expo માટે @molecule/app-video માંથી setProvider સાથે @molecule/app-video-expo વાપરો.',
}
