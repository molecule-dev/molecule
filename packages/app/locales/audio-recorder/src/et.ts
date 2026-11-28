import type { AudioRecorderTranslations } from './types.js'

/** AudioRecorder translations for et. */
export const et: Partial<AudioRecorderTranslations> = {
  'audioRecorder.unsupported': 'Heli salvestamine ei ole selles brauseris toetatud',
  'audioRecorder.unsupportedDevice': 'Heli salvestamine ei ole selles seadmes toetatud',
  'audioRecorder.missingProvider':
    'Seadista heli salvestamine funktsioonis setupProviders(). Impordi provider paketist {{bond}} ja kutsu setProvider(provider) paketist {{core}} funktsioonis setupProviders().',
  'audioRecorder.error': 'Salvestamine ebaõnnestus. Palun proovige uuesti.',
  'audioRecorder.permissionDenied':
    'Mikrofoni kasutusluba keelatud. Luba juurdepääs ja proovi uuesti.',
  'audioRecorder.pause': 'Paus',
  'audioRecorder.resume': 'CV',
  'audioRecorder.stop': 'Stopp',
  'audioRecorder.elapsed': 'Elapsed {{time}}',
  'audioRecorder.statusPaused': 'Peatatud',
  'audioRecorder.statusProcessed': 'Salvestatud',
  'audioRecorder.statusError': 'Viga',
  'audioRecorder.statusIdle': 'Salvestamiseks valmis',
  'audioRecorder.group': 'Helisalvesti',
  'audioRecorder.record': 'Rekord',
  'audioRecorder.statusRecording': 'Salvestamine',
}
