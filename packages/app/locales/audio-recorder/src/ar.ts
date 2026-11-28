import type { AudioRecorderTranslations } from './types.js'

/** AudioRecorder translations for ar. */
export const ar: Partial<AudioRecorderTranslations> = {
  'audioRecorder.pause': 'إيقاف مؤقت',
  'audioRecorder.resume': 'استئناف',
  'audioRecorder.statusPaused': 'متوقفة مؤقتًا',
  'audioRecorder.unsupported': 'لا يدعم هذا المتصفح تسجيل الصوت',
  'audioRecorder.unsupportedDevice': 'لا يدعم هذا الجهاز تسجيل الصوت',
  'audioRecorder.missingProvider':
    'اضبط تسجيل الصوت في setupProviders(). استورد provider من {{bond}} واستدعِ setProvider(provider) من {{core}} في setupProviders().',
  'audioRecorder.error': 'فشل التسجيل. يرجى المحاولة مرة أخرى.',
  'audioRecorder.permissionDenied':
    'تم رفض منح إذن الوصول إلى الميكروفون. امنح الإذن وحاول مرة أخرى.',
  'audioRecorder.stop': 'قف',
  'audioRecorder.elapsed': 'الوقت المنقضي {{time}}',
  'audioRecorder.statusProcessed': 'تم التسجيل',
  'audioRecorder.statusError': 'خطأ',
  'audioRecorder.statusIdle': 'جاهز للتسجيل',
  'audioRecorder.group': 'مسجل الصوت',
  'audioRecorder.record': 'سِجِلّ',
  'audioRecorder.statusRecording': 'تسجيل',
}
