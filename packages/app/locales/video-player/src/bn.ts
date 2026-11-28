import type { VideoPlayerTranslations } from './types.js'

/** VideoPlayer translations for bn. */
export const bn: Partial<VideoPlayerTranslations> = {
  'video.pause': 'বিরতি',
  'video.play': 'খেলা',
  'video.seek': 'সময় পরিবর্তন',
  'video.mute': 'নিঃশব্দ',
  'video.unmute': 'শব্দ চালু',
  'video.fullscreen': 'পূর্ণ পর্দা',
  'video.captions': 'উপশিরোনাম',
  'video.error.missingProvider':
    'VideoPlayer রেন্ডার করার আগে setupProviders()-এ একটি ভিডিও প্রোভাইডার সংযুক্ত করুন। Expo-র জন্য @molecule/app-video থেকে setProvider-এর সঙ্গে @molecule/app-video-expo ব্যবহার করুন।',
}
