import type { VideoPlayerTranslations } from './types.js'

/** VideoPlayer translations for el. */
export const el: Partial<VideoPlayerTranslations> = {
  'video.pause': 'Παύση',
  'video.play': 'Αναπαραγωγή',
  'video.seek': 'Μετάβαση',
  'video.mute': 'Σίγαση',
  'video.unmute': 'Κατάργηση σίγασης',
  'video.fullscreen': 'Πλήρης οθόνη',
  'video.captions': 'Υπότιτλοι',
  'video.error.missingProvider':
    'Συνδέστε έναν πάροχο βίντεο στη συνάρτηση setupProviders() πριν από την απόδοση του VideoPlayer. Για το Expo, χρησιμοποιήστε το @molecule/app-video-expo με τη setProvider από το @molecule/app-video.',
}
