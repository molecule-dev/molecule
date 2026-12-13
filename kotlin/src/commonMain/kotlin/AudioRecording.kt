package dev.molecule
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.material3.Button
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Deferred
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

data class AudioRecording(
  val file: PickedFile,
  val durationSeconds: Int,
) {
  val mimeType get() = file.type

  suspend fun bytes() = file.bytes(Int.MAX_VALUE)
}

enum class RecordingError { Unsupported, PermissionDenied, StartFailed, RecordingFailed }

sealed interface RecordingResult {
  data class Recorded(
    val recording: AudioRecording,
  ) : RecordingResult

  data object Discarded : RecordingResult

  data class Failed(
    val code: RecordingError,
  ) : RecordingResult
}

interface RecordingSession {
  val result: Deferred<RecordingResult>

  fun getDurationSeconds(): Double

  fun pause()

  fun resume()

  fun stop()

  fun discard()
}

class RecordingFailure(
  val code: RecordingError,
) : Exception(code.name)

fun interface RecordingProvider {
  suspend fun start(mimeType: String?): RecordingSession
}

val recordingKey = Key<RecordingProvider>("audio-recording")

private enum class RecorderStatus(
  val fallback: String,
) {
  Idle("Ready to record"),
  Recording("Recording"),
  Paused("Paused"),
  Processed("Recorded"),
  Error("Error"),
}

@Composable
fun MoleculeAudioRecorder(
  provider: RecordingProvider?,
  onRecorded: (AudioRecording) -> Unit,
  onError: (RecordingError) -> Unit = {},
  mimeType: String? = null,
  maxDurationSeconds: Int = 0,
) {
  val success by rememberUpdatedState(onRecorded)
  val failure by rememberUpdatedState(onError)
  val limit by rememberUpdatedState(maxDurationSeconds)
  var session by remember(provider) { mutableStateOf<RecordingSession?>(null) }
  var busy by remember(provider) { mutableStateOf(false) }
  var status by remember(provider) { mutableStateOf(RecorderStatus.Idle) }
  var elapsed by remember(provider) { mutableIntStateOf(0) }
  var problem by remember(provider) { mutableStateOf<RecordingError?>(null) }

  fun fail(code: RecordingError) {
    problem = code
    status = RecorderStatus.Error
    failure(code)
  }
  LaunchedEffect(busy, provider) {
    if (!busy) return@LaunchedEffect
    if (provider == null) {
      busy = false
      fail(RecordingError.Unsupported)
      return@LaunchedEffect
    }
    val result =
      try {
        val active = provider.start(mimeType)
        session = active
        status = RecorderStatus.Recording
        try {
          coroutineScope {
            val timer =
              launch {
                while (!active.result.isCompleted) {
                  elapsed = active.getDurationSeconds().toInt()
                  if (limit > 0 && elapsed >= limit) {
                    active.stop()
                    break
                  }
                  delay(150)
                }
              }
            try {
              active.result.await()
            } finally {
              timer.cancel()
            }
          }
        } finally {
          if (!active.result.isCompleted) active.discard()
        }
      } catch (cancelled: CancellationException) {
        throw cancelled
      } catch (error: RecordingFailure) {
        RecordingResult.Failed(error.code)
      } catch (_: Exception) {
        RecordingResult.Failed(if (session == null) RecordingError.StartFailed else RecordingError.RecordingFailed)
      } finally {
        session = null
        busy = false
      }
    when (result) {
      is RecordingResult.Recorded -> {
        elapsed = result.recording.durationSeconds
        status = RecorderStatus.Processed
        success(result.recording)
      }
      is RecordingResult.Failed -> fail(result.code)
      RecordingResult.Discarded -> if (problem == null) status = RecorderStatus.Idle
    }
  }

  fun control(action: RecordingSession.() -> Unit) {
    val active = session ?: return
    try {
      active.action()
    } catch (_: Exception) {
      active.discard()
      fail(RecordingError.RecordingFailed)
    }
  }
  val group = t("audioRecorder.group", "Audio recorder")
  Column(Modifier.semantics { contentDescription = group }) {
    Text(t("audioRecorder.status" + status.name, status.fallback))
    val time = "${elapsed / 60}:${(elapsed % 60).toString().padStart(2,'0')}"
    Text(t("audioRecorder.elapsed", "Elapsed {{time}}", mapOf("time" to time)))
    problem?.let {
      val message =
        when (it) {
          RecordingError.Unsupported -> t("audioRecorder.unsupported", "Audio recording is not supported on this device")
          RecordingError.PermissionDenied ->
            t(
              "audioRecorder.permissionDenied",
              "Microphone permission denied. Allow access and try again.",
            )
          else -> t("audioRecorder.failed", "Recording failed. Please try again.")
        }
      Text(message, color = MaterialTheme.colorScheme.error)
    }
    FlowRow {
      if (session == null) {
        Button({
          problem = null
          elapsed = 0
          busy = true
        }, enabled = !busy) { Text(t("audioRecorder.record", "Record")) }
      } else {
        if (status == RecorderStatus.Paused) {
          Button({
            control {
              resume()
              status = RecorderStatus.Recording
            }
          }) { Text(t("audioRecorder.resume", "Resume")) }
        } else {
          Button({
            control {
              pause()
              status = RecorderStatus.Paused
            }
          }) { Text(t("audioRecorder.pause", "Pause")) }
        }
        Button({ control { stop() } }) { Text(t("audioRecorder.stop", "Stop")) }
      }
    }
  }
}
