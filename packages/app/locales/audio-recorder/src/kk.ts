import type { AudioRecorderTranslations } from './types.js'

/** AudioRecorder translations for kk. */
export const kk: Partial<AudioRecorderTranslations> = {
  'audioRecorder.unsupported': 'Бұл браузерде аудио жазу мүмкіндігі жоқ',
  'audioRecorder.unsupportedDevice': 'Бұл құрылғыда аудио жазу мүмкіндігі жоқ',
  'audioRecorder.missingProvider':
    'Аудио жазуды setupProviders() ішінде баптаңыз. {{bond}} ішінен provider импорттаңыз және setupProviders() ішінде {{core}} ішінен setProvider(provider) шақырыңыз.',
  'audioRecorder.error': 'Жазу сәтсіз аяқталды. Қайталап көріңіз.',
  'audioRecorder.permissionDenied':
    'Микрофонға рұқсат берілмеді. Кіруге рұқсат беріп, қайталап көріңіз.',
  'audioRecorder.pause': 'Кідірту',
  'audioRecorder.resume': 'Түйіндеме',
  'audioRecorder.stop': 'Тоқта',
  'audioRecorder.elapsed': 'Өткен {{time}}',
  'audioRecorder.statusPaused': 'Кідіртілді',
  'audioRecorder.statusProcessed': 'Жазылған',
  'audioRecorder.statusError': 'Қате',
  'audioRecorder.statusIdle': 'Жазуға дайын',
  'audioRecorder.group': 'Аудио жазғыш',
  'audioRecorder.record': 'Жазба',
  'audioRecorder.statusRecording': 'Жазу',
}
