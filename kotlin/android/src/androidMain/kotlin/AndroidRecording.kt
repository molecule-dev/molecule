package dev.molecule
import android.Manifest.permission.RECORD_AUDIO
import android.content.pm.PackageManager
import android.media.MediaRecorder
import android.os.Build
import android.os.SystemClock
import androidx.activity.ComponentActivity
import androidx.activity.result.contract.ActivityResultContracts
import androidx.lifecycle.DefaultLifecycleObserver
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleOwner
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import java.io.File

/** Foreground-only capture. A call to start may display Android's permission dialog. */
class AndroidRecording(
  private val activity: ComponentActivity,
) : RecordingProvider,
  DefaultLifecycleObserver {
  private var request: CompletableDeferred<Boolean>? = null
  private val permission =
    activity.registerForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
      request?.complete(granted)
      request = null
    }
  private var active: AndroidCapture? = null

  init {
    activity.lifecycle.addObserver(this)
  }

  override fun onStop(owner: LifecycleOwner) {
    active?.discard()
    active = null
  }

  override fun onDestroy(owner: LifecycleOwner) {
    request?.cancel()
    request = null
  }

  @Suppress("DEPRECATION")
  private fun recorder() = if (Build.VERSION.SDK_INT >= 31) MediaRecorder(activity) else MediaRecorder()

  override suspend fun start(mimeType: String?): RecordingSession =
    withContext(Dispatchers.Main.immediate) {
      if (!activity.packageManager.hasSystemFeature(PackageManager.FEATURE_MICROPHONE)) throw RecordingFailure(RecordingError.Unsupported)
      if (activity.checkSelfPermission(RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) {
        val pending =
          request ?: CompletableDeferred<Boolean>().also {
            request = it
            try {
              permission.launch(RECORD_AUDIO)
            } catch (error: Exception) {
              request = null
              throw error
            }
          }
        if (!pending.await()) throw RecordingFailure(RecordingError.PermissionDenied)
      }
      if (!activity.lifecycle.currentState.isAtLeast(Lifecycle.State.STARTED) ||
        active?.result?.isCompleted == false
      ) {
        throw RecordingFailure(RecordingError.StartFailed)
      }
      val file = File.createTempFile("recording-", ".m4a", activity.cacheDir)
      var media: MediaRecorder? = null
      try {
        val device = recorder()
        media = device
        device.setAudioSource(MediaRecorder.AudioSource.MIC)
        device.setOutputFormat(MediaRecorder.OutputFormat.MPEG_4)
        device.setAudioEncoder(MediaRecorder.AudioEncoder.AAC)
        device.setOutputFile(file)
        device.prepare()
        device.start()
        AndroidCapture(device, file).also { active = it }
      } catch (error: Exception) {
        media?.release()
        file.delete()
        throw RecordingFailure(if (error is SecurityException) RecordingError.PermissionDenied else RecordingError.StartFailed)
      }
    }
}

private class AndroidCapture(
  private val device: MediaRecorder,
  private val output: File,
) : RecordingSession {
  override val result = CompletableDeferred<RecordingResult>()
  private var accumulated = 0L
  private var started: Long? = SystemClock.elapsedRealtime()

  init {
    device.setOnErrorListener { _, _, _ -> fail() }
  }

  private fun elapsed() = accumulated + (started?.let { SystemClock.elapsedRealtime() - it } ?: 0L)

  override fun getDurationSeconds() = elapsed() / 1000.0

  private fun freeze() {
    accumulated = elapsed()
    started = null
  }

  private fun finish(outcome: RecordingResult) {
    if (result.isCompleted) return
    freeze()
    try {
      device.release()
    } finally {
      output.delete()
      result.complete(outcome)
    }
  }

  private fun fail() = finish(RecordingResult.Failed(RecordingError.RecordingFailed))

  override fun pause() {
    if (result.isCompleted || started == null) return
    try {
      device.pause()
      freeze()
    } catch (_: RuntimeException) {
      fail()
    }
  }

  override fun resume() {
    if (result.isCompleted || started != null) return
    try {
      device.resume()
      started = SystemClock.elapsedRealtime()
    } catch (_: RuntimeException) {
      fail()
    }
  }

  override fun stop() {
    if (result.isCompleted) return
    freeze()
    try {
      device.stop()
      val data = output.readBytes()
      check(data.isNotEmpty())
      val file = PickedFile("recording.m4a", data.size.toLong(), "audio/mp4") { data.copyOf() }
      finish(RecordingResult.Recorded(AudioRecording(file, getDurationSeconds().toInt())))
    } catch (_: Exception) {
      fail()
    }
  }

  override fun discard() = finish(RecordingResult.Discarded)
}
