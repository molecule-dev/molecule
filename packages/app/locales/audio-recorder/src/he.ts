import type { AudioRecorderTranslations } from './types.js'

/** AudioRecorder translations for he. */
export const he: Partial<AudioRecorderTranslations> = {
  'audioRecorder.unsupported': 'הקלטת אודיו אינה נתמכת בדפדפן זה',
  'audioRecorder.unsupportedDevice': 'הקלטת אודיו אינה נתמכת במכשיר זה',
  'audioRecorder.missingProvider':
    'יש להגדיר הקלטת אודיו ב-setupProviders(). יש לייבא provider מ-{{bond}} ולקרוא ל-setProvider(provider) מ-{{core}} ב-setupProviders().',
  'audioRecorder.error': 'ההקלטה נכשלה. אנא נסה שוב.',
  'audioRecorder.permissionDenied': 'הרשאת המיקרופון נדחתה. יש לאפשר גישה ולנסות שוב.',
  'audioRecorder.pause': 'הַפסָקָה',
  'audioRecorder.resume': 'קוֹרוֹת חַיִים',
  'audioRecorder.stop': 'לְהַפְסִיק',
  'audioRecorder.elapsed': 'חלף {{time}}',
  'audioRecorder.statusPaused': 'מושהה',
  'audioRecorder.statusProcessed': 'מוּקלָט',
  'audioRecorder.statusError': 'שְׁגִיאָה',
  'audioRecorder.statusIdle': 'מוכן להקלטה',
  'audioRecorder.group': 'מקליט שמע',
  'audioRecorder.record': 'רְשׁוּמָה',
  'audioRecorder.statusRecording': 'הַקלָטָה',
}
