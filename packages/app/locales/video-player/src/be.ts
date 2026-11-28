import type { VideoPlayerTranslations } from './types.js'

/** VideoPlayer translations for be. */
export const be: Partial<VideoPlayerTranslations> = {
  'video.pause': 'Паўза',
  'video.play': 'Гуляць',
  'video.seek': 'Пермотка',
  'video.mute': 'Выключыць гук',
  'video.unmute': 'Уключыць гук',
  'video.fullscreen': 'Поўны экран',
  'video.captions': 'Субтытры',
  'video.error.missingProvider':
    'Прывяжыце відэапастаўшчыка ў setupProviders() перад адлюстраваннем VideoPlayer. Для Expo выкарыстоўвайце @molecule/app-video-expo разам з setProvider з @molecule/app-video.',
}
