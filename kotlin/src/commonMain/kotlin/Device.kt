package dev.molecule

import androidx.compose.foundation.layout.Row
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect

interface Clipboard {
  fun write(value: String)

  fun read(): String?
}

interface AudioPlayer : AutoCloseable {
  val positionMs: Long
  val durationMs: Long

  fun play()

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
fun MoleculeAudioControls(player: AudioPlayer) {
  DisposableEffect(player) { onDispose { player.pause() } }
  Row {
    TextButton(onClick = { player.play() }) { Text(t("audio.play", "Play")) }
    TextButton(onClick = { player.pause() }) { Text(t("audio.pause", "Pause")) }
    TextButton(onClick = {
      player.pause()
      player.seek(0)
    }) { Text(t("audio.stop", "Stop")) }
  }
}
