import type { AudioRecorderTranslations } from './types.js'

/** AudioRecorder translations for cs. */
export const cs: Partial<AudioRecorderTranslations> = {
  'audioRecorder.pause': 'Pozastavit',
  'audioRecorder.resume': 'Obnovit',
  'audioRecorder.statusPaused': 'Pozastaveno',
  'audioRecorder.unsupported': 'Nahrávání zvuku není v tomto prohlížeči podporováno',
  'audioRecorder.unsupportedDevice': 'Nahrávání zvuku není na tomto zařízení podporováno',
  'audioRecorder.missingProvider':
    'Nastavte nahrávání zvuku v setupProviders(). Importujte provider z {{bond}} a zavolejte setProvider(provider) z {{core}} v setupProviders().',
  'audioRecorder.error': 'Nahrávání se nezdařilo. Zkuste to prosím znovu.',
  'audioRecorder.permissionDenied':
    'Přístup k mikrofonu byl zamítnut. Povolte přístup a zkuste to znovu.',
  'audioRecorder.stop': 'Zastávka',
  'audioRecorder.elapsed': 'Uplynulo {{time}}',
  'audioRecorder.statusProcessed': 'Nahráno',
  'audioRecorder.statusError': 'Chyba',
  'audioRecorder.statusIdle': 'Připraveno k nahrávání',
  'audioRecorder.group': 'Zvukový záznamník',
  'audioRecorder.record': 'Záznam',
  'audioRecorder.statusRecording': 'Záznam',
}
