@file:OptIn(kotlin.js.ExperimentalWasmJsInterop::class)

package dev.molecule
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.suspendCancellableCoroutine
import org.w3c.files.File
import kotlin.coroutines.resume
import kotlin.coroutines.resumeWithException
import kotlin.time.TimeSource

@JsFun(
  """(ready, fail) => {
  let cancelled = false
  if (typeof MediaRecorder !== 'function' || !navigator.mediaDevices?.getUserMedia) {
    fail('unsupported')
  } else {
    navigator.mediaDevices.getUserMedia({ audio: true }).then(
      (stream) => {
        if (cancelled) stream.getTracks().forEach((track) => track.stop())
        else ready(stream)
      },
      (error) =>
        fail(
          error.name === 'NotAllowedError' || error.name === 'SecurityError'
            ? 'permission'
            : 'start',
        ),
    )
  }
  return () => {
    cancelled = true
  }
}""",
)
private external fun acquireMic(
  ready: (JsAny) -> Unit,
  fail: (String) -> Unit,
): JsAny

@JsFun("cancel=>cancel()")
private external fun cancelAcquisition(cancel: JsAny)

@JsFun("stream=>stream.getTracks().forEach(track=>track.stop())")
private external fun releaseMic(stream: JsAny)

@JsFun(
  """(stream, preferred, finish, fail) => {
  const options =
    preferred && MediaRecorder.isTypeSupported(preferred) ? { mimeType: preferred } : undefined
  const recorder = new MediaRecorder(stream, options)
  const chunks = []
  recorder.ondataavailable = (event) => {
    if (event.data.size) chunks.push(event.data)
  }
  recorder.onerror = () => fail()
  recorder.onstop = () => {
    const type = recorder.mimeType || chunks[0]?.type || 'audio/webm'
    const suffix = {
      'audio/aac': '.aac',
      'audio/mp4': '.m4a',
      'audio/mpeg': '.mp3',
      'audio/ogg': '.ogg',
      'audio/wav': '.wav',
      'audio/webm': '.webm',
    }
    const extension = suffix[type.split(';')[0].trim()] || ''
    finish(new File(chunks, 'recording' + extension, { type }))
  }
  recorder.start()
  return recorder
}""",
)
private external fun startMedia(
  stream: JsAny,
  mimeType: String?,
  finish: (File) -> Unit,
  fail: () -> Unit,
): JsAny

@JsFun(
  """(recorder, action) => {
  if (action === 'release') {
    recorder.ondataavailable = null
    recorder.onerror = null
    recorder.onstop = null
    if (recorder.state !== 'inactive') recorder.stop()
  } else if (recorder.state !== 'inactive') recorder[action]()
}""",
)
private external fun operate(
  recorder: JsAny,
  action: String,
)

object BrowserRecording : RecordingProvider {
  override suspend fun start(mimeType: String?): RecordingSession =
    suspendCancellableCoroutine { continuation ->
      val cancel =
        acquireMic({ stream ->
          if (!continuation.isActive) {
            releaseMic(stream)
          } else {
            try {
              val session = MediaSession(stream, mimeType)
              continuation.resume(session) { _, abandoned, _ -> abandoned.discard() }
            } catch (_: Throwable) {
              releaseMic(stream)
              continuation.resumeWithException(RecordingFailure(RecordingError.StartFailed))
            }
          }
        }, { reason ->
          val code =
            when (reason) {
              "unsupported" -> RecordingError.Unsupported
              "permission" -> RecordingError.PermissionDenied
              else -> RecordingError.StartFailed
            }
          continuation.resumeWithException(RecordingFailure(code))
        })
      continuation.invokeOnCancellation { cancelAcquisition(cancel) }
    }
}

internal class MediaSession(
  private val stream: JsAny,
  mimeType: String?,
) : RecordingSession {
  override val result = CompletableDeferred<RecordingResult>()
  private var accumulated = 0.0
  private var started: kotlin.time.TimeMark? = TimeSource.Monotonic.markNow()
  private var stopping = false
  private val recorder =
    startMedia(stream, mimeType, { file ->
      complete(RecordingResult.Recorded(AudioRecording(webFile(file), getDurationSeconds().toInt())))
    }, { complete(RecordingResult.Failed(RecordingError.RecordingFailed)) })

  override fun getDurationSeconds() = accumulated + (started?.elapsedNow()?.inWholeMilliseconds ?: 0) / 1000.0

  private fun freeze() {
    accumulated = getDurationSeconds()
    started = null
  }

  private fun complete(value: RecordingResult) {
    if (result.isCompleted) return
    stopping = true
    freeze()
    try {
      operate(recorder, "release")
    } finally {
      releaseMic(stream)
      result.complete(value)
    }
  }

  private fun command(action: String) {
    try {
      operate(recorder, action)
    } catch (_: Throwable) {
      complete(RecordingResult.Failed(RecordingError.RecordingFailed))
    }
  }

  override fun pause() {
    if (stopping || started == null) return
    freeze()
    command("pause")
  }

  override fun resume() {
    if (stopping || started != null) return
    started = TimeSource.Monotonic.markNow()
    command("resume")
  }

  override fun stop() {
    if (stopping) return
    stopping = true
    freeze()
    command("stop")
  }

  override fun discard() {
    complete(RecordingResult.Discarded)
  }
}
