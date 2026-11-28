import type { AudioRecorderTranslations } from './types.js'

/** AudioRecorder translations for zh-TW. */
export const zhTW: Partial<AudioRecorderTranslations> = {
  'audioRecorder.unsupported': '此瀏覽器不支援音訊錄製。',
  'audioRecorder.unsupportedDevice': '此裝置不支援音訊錄製。',
  'audioRecorder.missingProvider':
    '請在 setupProviders() 中設定音訊錄製。從{{bond}}匯入provider，並在setupProviders()中從{{core}}呼叫setProvider(provider)。',
  'audioRecorder.error': '錄製失敗，請重試。',
  'audioRecorder.permissionDenied': '麥克風權限被拒絕。請允許訪問並重試。',
  'audioRecorder.pause': '暫停',
  'audioRecorder.resume': '恢復',
  'audioRecorder.stop': '停止',
  'audioRecorder.elapsed': '過去{{time}}',
  'audioRecorder.statusPaused': '暫停',
  'audioRecorder.statusProcessed': '已錄製',
  'audioRecorder.statusError': '錯誤',
  'audioRecorder.statusIdle': '準備錄製',
  'audioRecorder.group': '錄音機',
  'audioRecorder.record': '記錄',
  'audioRecorder.statusRecording': '記錄',
}
