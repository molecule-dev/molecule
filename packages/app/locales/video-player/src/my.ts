import type { VideoPlayerTranslations } from './types.js'

/** VideoPlayer translations for my. */
export const my: Partial<VideoPlayerTranslations> = {
  'video.pause': 'ခေတ္တရပ်ပါ',
  'video.play': 'ကစားပါ',
  'video.seek': 'ရှာဖွေပါ',
  'video.mute': 'အသံပိတ်ပါ',
  'video.unmute': 'အသံဖွင့်ပါ',
  'video.fullscreen': 'မျက်နှာပြင်အပြည့်',
  'video.captions': 'စာတန်း',
  'video.error.missingProvider':
    'VideoPlayer ကို မဖော်ပြမီ setupProviders() တွင် ဗီဒီယို ပံ့ပိုးသူကို ချိတ်ဆက်ပါ။ Expo အတွက် @molecule/app-video မှ setProvider နှင့်အတူ @molecule/app-video-expo ကို အသုံးပြုပါ။',
}
