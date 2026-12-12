package dev.molecule

import androidx.compose.foundation.layout.Row
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.rememberCoroutineScope
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.launch

interface Clipboard {
  suspend fun write(value: String)

  suspend fun read(): String?
}

interface AudioPlayer : AutoCloseable {
  val positionMs: Long
  val durationMs: Long

  suspend fun play()

  fun pause()

  fun seek(positionMs: Long)

  fun volume(level: Float)
}

fun interface AudioProvider {
  fun open(bytes: ByteArray): AudioPlayer
}

object Device {
  val clipboard = Key<Clipboard>("clipboard")
  val audio = Key<AudioProvider>("audio")
}

@Composable
fun MoleculeAudioControls(
  player: AudioPlayer,
  onFailure: (Exception) -> Unit,
) {
  val scope = rememberCoroutineScope()
  DisposableEffect(player) { onDispose { player.pause() } }
  Row {
    TextButton(onClick = {
      scope.launch {
        try {
          player.play()
        } catch (cancelled: CancellationException) {
          throw cancelled
        } catch (failure: Exception) {
          onFailure(failure)
        }
      }
    }) { Text(t("audio.play", "Play")) }
    TextButton(onClick = { player.pause() }) { Text(t("audio.pause", "Pause")) }
    TextButton(onClick = {
      player.pause()
      player.seek(0)
    }) { Text(t("audio.stop", "Stop")) }
  }
}
