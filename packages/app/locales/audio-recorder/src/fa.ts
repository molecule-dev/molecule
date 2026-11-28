import type { AudioRecorderTranslations } from './types.js'

/** AudioRecorder translations for fa. */
export const fa: Partial<AudioRecorderTranslations> = {
  'audioRecorder.unsupported': 'ضبط صدا در این مرورگر پشتیبانی نمی‌شود',
  'audioRecorder.unsupportedDevice': 'ضبط صدا در این دستگاه پشتیبانی نمی‌شود',
  'audioRecorder.missingProvider':
    'ضبط صدا را در setupProviders() پیکربندی کنید. provider از {{bond}} وارد کنید و setProvider(provider) را از {{core}} در setupProviders() فراخوانی کنید.',
  'audioRecorder.error': 'ضبط ناموفق بود. لطفاً دوباره امتحان کنید.',
  'audioRecorder.permissionDenied':
    'اجازه میکروفون رد شد. اجازه دسترسی بدهید و دوباره امتحان کنید.',
  'audioRecorder.pause': 'مکث',
  'audioRecorder.resume': 'رزومه',
  'audioRecorder.stop': 'توقف',
  'audioRecorder.elapsed': 'سپری شده {{time}}',
  'audioRecorder.statusPaused': 'مکث کرد',
  'audioRecorder.statusProcessed': 'ضبط شده',
  'audioRecorder.statusError': 'خطا',
  'audioRecorder.statusIdle': 'آماده ضبط',
  'audioRecorder.group': 'ضبط کننده صدا',
  'audioRecorder.record': 'رکورد',
  'audioRecorder.statusRecording': 'ضبط',
}
