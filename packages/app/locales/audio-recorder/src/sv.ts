import type { AudioRecorderTranslations } from './types.js'

/** AudioRecorder translations for sv. */
export const sv: Partial<AudioRecorderTranslations> = {
  'audioRecorder.pause': 'Pausa',
  'audioRecorder.resume': 'Återuppta',
  'audioRecorder.statusPaused': 'Pausad',
  'audioRecorder.unsupported': 'Ljudinspelning stöds inte i den här webbläsaren',
  'audioRecorder.unsupportedDevice': 'Ljudinspelning stöds inte på den här enheten',
  'audioRecorder.missingProvider':
    'Konfigurera ljudinspelning i setupProviders(). Importera provider från {{bond}} och anropa setProvider(provider) från {{core}} i setupProviders().',
  'audioRecorder.error': 'Inspelningen misslyckades. Försök igen.',
  'audioRecorder.permissionDenied': 'Mikrofonåtkomst nekad. Tillåt åtkomst och försök igen.',
  'audioRecorder.stop': 'Stopp',
  'audioRecorder.elapsed': 'Förflutit {{time}}',
  'audioRecorder.statusProcessed': 'Inspelad',
  'audioRecorder.statusError': 'Fel',
  'audioRecorder.statusIdle': 'Klar att spela in',
  'audioRecorder.group': 'Ljudinspelare',
  'audioRecorder.record': 'Spela in',
  'audioRecorder.statusRecording': 'Inspelning',
}
