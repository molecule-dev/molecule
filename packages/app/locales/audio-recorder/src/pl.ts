import type { AudioRecorderTranslations } from './types.js'

/** AudioRecorder translations for pl. */
export const pl: Partial<AudioRecorderTranslations> = {
  'audioRecorder.pause': 'Pauza',
  'audioRecorder.resume': 'Wznów',
  'audioRecorder.statusPaused': 'Wstrzymany',
  'audioRecorder.unsupported': 'Nagrywanie dźwięku nie jest obsługiwane w tej przeglądarce',
  'audioRecorder.unsupportedDevice': 'Nagrywanie dźwięku nie jest obsługiwane na tym urządzeniu',
  'audioRecorder.missingProvider':
    'Skonfiguruj nagrywanie dźwięku w setupProviders(). Zaimportuj provider z {{bond}} i wywołaj setProvider(provider) z {{core}} w setupProviders().',
  'audioRecorder.error': 'Nagrywanie nie powiodło się. Spróbuj ponownie.',
  'audioRecorder.permissionDenied':
    'Odmowa dostępu do mikrofonu. Zezwól na dostęp i spróbuj ponownie.',
  'audioRecorder.stop': 'Zatrzymywać się',
  'audioRecorder.elapsed': 'Upłynął {{time}}',
  'audioRecorder.statusProcessed': 'Nagrany',
  'audioRecorder.statusError': 'Błąd',
  'audioRecorder.statusIdle': 'Gotowy do nagrywania',
  'audioRecorder.group': 'Rejestrator dźwięku',
  'audioRecorder.record': 'Nagrywać',
  'audioRecorder.statusRecording': 'Nagranie',
}
