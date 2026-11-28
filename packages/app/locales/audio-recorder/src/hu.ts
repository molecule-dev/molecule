import type { AudioRecorderTranslations } from './types.js'

/** AudioRecorder translations for hu. */
export const hu: Partial<AudioRecorderTranslations> = {
  'audioRecorder.pause': 'Szünet',
  'audioRecorder.resume': 'Folytatás',
  'audioRecorder.statusPaused': 'Szüneteltetve',
  'audioRecorder.unsupported': 'A hangfelvétel nem támogatott ebben a böngészőben',
  'audioRecorder.unsupportedDevice': 'A hangfelvétel nem támogatott ezen az eszközön',
  'audioRecorder.missingProvider':
    'Állítsd be a hangfelvételt a setupProviders() függvényben. Importáld a provider-t a {{bond}}-ból, és hívd meg a setProvider(provider) függvényt a {{core}}-ból a setupProviders() függvényben.',
  'audioRecorder.error': 'A felvétel sikertelen. Próbáld újra.',
  'audioRecorder.permissionDenied':
    'Mikrofonengedély megtagadva. Engedélyezze a hozzáférést, és próbálja újra.',
  'audioRecorder.stop': 'Stop',
  'audioRecorder.elapsed': 'Eltelt idő {{time}}',
  'audioRecorder.statusProcessed': 'Felvétel',
  'audioRecorder.statusError': 'Hiba',
  'audioRecorder.statusIdle': 'Készen áll a felvételre',
  'audioRecorder.group': 'Hangrögzítő',
  'audioRecorder.record': 'Rekord',
  'audioRecorder.statusRecording': 'Felvétel',
}
