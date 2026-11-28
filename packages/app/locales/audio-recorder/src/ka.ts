import type { AudioRecorderTranslations } from './types.js'

/** AudioRecorder translations for ka. */
export const ka: Partial<AudioRecorderTranslations> = {
  'audioRecorder.unsupported': 'აუდიოჩანაწერი ამ ბრაუზერში მხარდაჭერილი არ არის',
  'audioRecorder.unsupportedDevice': 'ამ მოწყობილობაზე აუდიოს ჩაწერა მხარდაჭერილი არ არის',
  'audioRecorder.missingProvider':
    'დააყენეთ აუდიოს ჩაწერა setupProviders()-ში. შემოიტანეთ provider {{bond}}-დან და გამოიძახეთ setProvider(provider) {{core}}-დან setupProviders()-ში.',
  'audioRecorder.error': 'ჩაწერა ვერ მოხერხდა. გთხოვთ, სცადოთ ხელახლა.',
  'audioRecorder.permissionDenied':
    'მიკროფონზე წვდომის ნებართვა უარყოფილია. დაუშვით წვდომა და სცადეთ ხელახლა.',
  'audioRecorder.pause': 'პაუზა',
  'audioRecorder.resume': 'რეზიუმე',
  'audioRecorder.stop': 'გაჩერება',
  'audioRecorder.elapsed': 'გასული {{time}}',
  'audioRecorder.statusPaused': 'შეჩერებულია',
  'audioRecorder.statusProcessed': 'ჩაწერილია',
  'audioRecorder.statusError': 'შეცდომა',
  'audioRecorder.statusIdle': 'ჩასაწერად მზადაა',
  'audioRecorder.group': 'აუდიო ჩამწერი',
  'audioRecorder.record': 'ჩანაწერი',
  'audioRecorder.statusRecording': 'ჩაწერა',
}
