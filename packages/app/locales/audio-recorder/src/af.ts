import type { AudioRecorderTranslations } from './types.js'

/** AudioRecorder translations for af. */
export const af: Partial<AudioRecorderTranslations> = {
  'audioRecorder.unsupported': 'Oudio-opname word nie in hierdie blaaier ondersteun nie',
  'audioRecorder.unsupportedDevice': 'Oudio-opname word nie op hierdie toestel ondersteun nie',
  'audioRecorder.missingProvider':
    'Stel oudio-opname in setupProviders() op. Voer provider vanaf {{bond}} in en roep setProvider(provider) vanaf {{core}} in setupProviders() aan.',
  'audioRecorder.error': 'Opname het misluk. Probeer asseblief weer.',
  'audioRecorder.permissionDenied':
    'Mikrofoontoestemming geweier. Laat toegang toe en probeer weer.',
  'audioRecorder.pause': 'Pouseer',
  'audioRecorder.resume': 'CV',
  'audioRecorder.stop': 'Stop',
  'audioRecorder.elapsed': 'Verstreke {{time}}',
  'audioRecorder.statusPaused': 'Onderbreek',
  'audioRecorder.statusProcessed': 'Opgeneem',
  'audioRecorder.statusError': 'Fout',
  'audioRecorder.statusIdle': 'Gereed om op te neem',
  'audioRecorder.group': 'Oudio-opnemer',
  'audioRecorder.record': 'Rekord',
  'audioRecorder.statusRecording': 'Opname',
}
