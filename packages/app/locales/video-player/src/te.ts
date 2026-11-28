import type { VideoPlayerTranslations } from './types.js'

/** VideoPlayer translations for te. */
export const te: Partial<VideoPlayerTranslations> = {
  'video.pause': 'విరామం',
  'video.play': 'ఆట',
  'video.seek': 'శోధించు',
  'video.mute': 'మ్యూట్ చేయి',
  'video.unmute': 'అన్మ్యూట్ చేయి',
  'video.fullscreen': 'పూర్తి స్క్రీన్',
  'video.captions': 'ఉపశీర్షికలు',
  'video.error.missingProvider':
    'VideoPlayer రెండర్ చేయడానికి ముందు setupProviders()లో వీడియో ప్రొవైడర్‌ను అనుసంధానించండి. Expo కోసం @molecule/app-video లోని setProviderతో @molecule/app-video-expo ఉపయోగించండి.',
}
