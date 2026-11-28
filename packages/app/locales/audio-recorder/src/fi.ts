import type { AudioRecorderTranslations } from './types.js'

/** AudioRecorder translations for fi. */
export const fi: Partial<AudioRecorderTranslations> = {
  'audioRecorder.pause': 'Tauko',
  'audioRecorder.resume': 'Jatka',
  'audioRecorder.statusPaused': 'Keskeytetty',
  'audioRecorder.unsupported': 'Äänitallennusta ei tueta tässä selaimessa',
  'audioRecorder.unsupportedDevice': 'Äänitallennusta ei tueta tällä laitteella',
  'audioRecorder.missingProvider':
    'Määritä äänitallennus funktiossa setupProviders(). Tuo provider kohdasta {{bond}} ja kutsu setProvider(provider) kohdasta {{core}} kohdassa setupProviders().',
  'audioRecorder.error': 'Tallennus epäonnistui. Yritä uudelleen.',
  'audioRecorder.permissionDenied':
    'Mikrofonin käyttöoikeus evätty. Salli käyttö ja yritä uudelleen.',
  'audioRecorder.stop': 'Stop',
  'audioRecorder.elapsed': 'Kulunut {{time}}',
  'audioRecorder.statusProcessed': 'Tallennettu',
  'audioRecorder.statusError': 'Virhe',
  'audioRecorder.statusIdle': 'Valmis tallentamaan',
  'audioRecorder.group': 'Ääninauhuri',
  'audioRecorder.record': 'Tallentaa',
  'audioRecorder.statusRecording': 'Äänitys',
}
