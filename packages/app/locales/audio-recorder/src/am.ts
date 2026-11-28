import type { AudioRecorderTranslations } from './types.js'

/** AudioRecorder translations for am. */
export const am: Partial<AudioRecorderTranslations> = {
  'audioRecorder.unsupported': 'የድምጽ ቀረጻ በዚህ አሳሽ ውስጥ አይደገፍም',
  'audioRecorder.unsupportedDevice': 'ይህ መሣሪያ የድምጽ ቀረጻን አይደግፍም',
  'audioRecorder.missingProvider':
    'የድምጽ ቀረጻን በsetupProviders() ውስጥ አዋቅር። provider ከ {{bond}} አስመጣ እና ከ {{core}} በ setupProviders() setProvider(provider) ን ደውል።',
  'audioRecorder.error': 'ቀረጻ አልተሳካም። እባክዎ እንደገና ይሞክሩ።',
  'audioRecorder.permissionDenied': 'የማይክሮፎን ፈቃድ ተከልክሏል። መዳረሻ ይፍቀዱ እና እንደገና ይሞክሩ።',
  'audioRecorder.pause': 'ለአፍታ አቁም',
  'audioRecorder.resume': 'የስራ ልምድ ማስረጃ',
  'audioRecorder.stop': 'ተወ',
  'audioRecorder.elapsed': 'አልፏል {{time}}',
  'audioRecorder.statusPaused': 'ለአፍታ ቆሟል',
  'audioRecorder.statusProcessed': 'ተመዝግቧል',
  'audioRecorder.statusError': 'ስህተት',
  'audioRecorder.statusIdle': 'ለመቅዳት ዝግጁ',
  'audioRecorder.group': 'የድምጽ መቅጃ',
  'audioRecorder.record': 'መዝገብ',
  'audioRecorder.statusRecording': 'ቀረጻ',
}
