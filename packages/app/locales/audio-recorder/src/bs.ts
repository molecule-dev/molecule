import type { AudioRecorderTranslations } from './types.js'

/** AudioRecorder translations for bs. */
export const bs: Partial<AudioRecorderTranslations> = {
  'audioRecorder.unsupported': 'Snimanje zvuka nije podržano u ovom pregledniku',
  'audioRecorder.unsupportedDevice': 'Snimanje zvuka nije podržano na ovom uređaju',
  'audioRecorder.missingProvider':
    'Podesite snimanje zvuka u setupProviders(). Uvezite provider iz {{bond}} i pozovite setProvider(provider) iz {{core}} u setupProviders().',
  'audioRecorder.error': 'Snimanje nije uspjelo. Pokušajte ponovo.',
  'audioRecorder.permissionDenied':
    'Dozvola za mikrofon je odbijena. Dozvolite pristup i pokušajte ponovo.',
  'audioRecorder.pause': 'Pauza',
  'audioRecorder.resume': 'Životopis',
  'audioRecorder.stop': 'Zaustavi',
  'audioRecorder.elapsed': 'Proteklo {{time}}',
  'audioRecorder.statusPaused': 'Pauzirano',
  'audioRecorder.statusProcessed': 'Snimljeno',
  'audioRecorder.statusError': 'Greška',
  'audioRecorder.statusIdle': 'Spremno za snimanje',
  'audioRecorder.group': 'Snimač zvuka',
  'audioRecorder.record': 'Zapis',
  'audioRecorder.statusRecording': 'Snimanje',
}
