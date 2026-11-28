import type { AudioRecorderTranslations } from './types.js'

/** AudioRecorder translations for zh. */
export const zh: Partial<AudioRecorderTranslations> = {
  'audioRecorder.pause': '暂停',
  'audioRecorder.resume': '恢复',
  'audioRecorder.statusPaused': '已暂停',
  'audioRecorder.unsupported': '此浏览器不支持音频录制。',
  'audioRecorder.unsupportedDevice': '此设备不支持音频录制。',
  'audioRecorder.missingProvider':
    '请在 setupProviders() 中配置音频录制。从{{bond}}导入provider，并在setupProviders()中从{{core}}调用setProvider(provider)。',
  'audioRecorder.error': '录制失败，请重试。',
  'audioRecorder.permissionDenied': '麦克风权限被拒绝。请允许访问并重试。',
  'audioRecorder.stop': '停止',
  'audioRecorder.elapsed': '过去{{time}}',
  'audioRecorder.statusProcessed': '已录制',
  'audioRecorder.statusError': '错误',
  'audioRecorder.statusIdle': '准备录制',
  'audioRecorder.group': '录音机',
  'audioRecorder.record': '记录',
  'audioRecorder.statusRecording': '记录',
}
