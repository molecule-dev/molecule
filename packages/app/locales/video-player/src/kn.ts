import type { VideoPlayerTranslations } from './types.js'

/** VideoPlayer translations for kn. */
export const kn: Partial<VideoPlayerTranslations> = {
  'video.pause': 'ವಿರಾಮಗೊಳಿಸಿ',
  'video.play': 'ಪ್ಲೇ ಮಾಡಿ',
  'video.seek': 'ಹುಡುಕಿ',
  'video.mute': 'ಮ್ಯೂಟ್ ಮಾಡಿ',
  'video.unmute': 'ಅನ್ಮ್ಯೂಟ್ ಮಾಡಿ',
  'video.fullscreen': 'ಪೂರ್ಣ ಪರದೆ',
  'video.captions': 'ಉಪಶೀರ್ಷಿಕೆಗಳು',
  'video.error.missingProvider':
    'VideoPlayer ಅನ್ನು ರೆಂಡರ್ ಮಾಡುವ ಮೊದಲು setupProviders() ನಲ್ಲಿ ವೀಡಿಯೊ ಪೂರೈಕೆದಾರರನ್ನು ಜೋಡಿಸಿ. Expo ಗಾಗಿ @molecule/app-video ನಿಂದ setProvider ಜೊತೆಗೆ @molecule/app-video-expo ಬಳಸಿ.',
}
