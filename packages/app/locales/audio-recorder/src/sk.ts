import type { AudioRecorderTranslations } from './types.js'

/** AudioRecorder translations for sk. */
export const sk: Partial<AudioRecorderTranslations> = {
  'audioRecorder.unsupported': 'Nahrávanie zvuku nie je v tomto prehliadači podporované',
  'audioRecorder.unsupportedDevice': 'Nahrávanie zvuku nie je na tomto zariadení podporované',
  'audioRecorder.missingProvider':
    'Nastavte nahrávanie zvuku v setupProviders(). Importujte provider z {{bond}} a zavolajte setProvider(provider) z {{core}} v setupProviders().',
  'audioRecorder.error': 'Nahrávanie zlyhalo. Skúste to znova.',
  'audioRecorder.permissionDenied':
    'Prístup k mikrofónu bol zamietnutý. Povoľte prístup a skúste to znova.',
  'audioRecorder.pause': 'Pozastaviť',
  'audioRecorder.resume': 'Životopis',
  'audioRecorder.stop': 'Zastaviť',
  'audioRecorder.elapsed': 'Uplynulý čas {{time}}',
  'audioRecorder.statusPaused': 'Pozastavené',
  'audioRecorder.statusProcessed': 'Zaznamenané',
  'audioRecorder.statusError': 'Chyba',
  'audioRecorder.statusIdle': 'Pripravené na nahrávanie',
  'audioRecorder.group': 'Zvukový záznamník',
  'audioRecorder.record': 'Záznam',
  'audioRecorder.statusRecording': 'Nahrávanie',
}
