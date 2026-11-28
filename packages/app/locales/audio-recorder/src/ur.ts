import type { AudioRecorderTranslations } from './types.js'

/** AudioRecorder translations for ur. */
export const ur: Partial<AudioRecorderTranslations> = {
  'audioRecorder.unsupported': 'اس براؤزر میں آڈیو ریکارڈنگ کی سہولت نہیں ہے۔',
  'audioRecorder.unsupportedDevice': 'اس ڈیوائس میں آڈیو ریکارڈنگ کی سہولت نہیں ہے۔',
  'audioRecorder.missingProvider':
    'setupProviders() میں آڈیو ریکارڈنگ کی ترتیب دیں۔ {{bond}} سے provider درآمد کریں اور setupProviders() میں {{core}} سے setProvider(provider) کال کریں۔',
  'audioRecorder.error': 'ریکارڈنگ ناکام ہو گئی۔ براہ کرم دوبارہ کوشش کریں۔',
  'audioRecorder.permissionDenied':
    'مائیکروفون کی اجازت مسترد کر دی گئی۔ رسائی کی اجازت دیں اور دوبارہ کوشش کریں۔',
  'audioRecorder.pause': 'توقف',
  'audioRecorder.resume': 'دوبارہ شروع کریں۔',
  'audioRecorder.stop': 'رک جاؤ',
  'audioRecorder.elapsed': 'گزر گیا {{time}}',
  'audioRecorder.statusPaused': 'روک دیا گیا',
  'audioRecorder.statusProcessed': 'ریکارڈ شدہ',
  'audioRecorder.statusError': 'خرابی',
  'audioRecorder.statusIdle': 'ریکارڈ کرنے کے لیے تیار ہیں۔',
  'audioRecorder.group': 'آڈیو ریکارڈر',
  'audioRecorder.record': 'ریکارڈ',
  'audioRecorder.statusRecording': 'ریکارڈنگ',
}
