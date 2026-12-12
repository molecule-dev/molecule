package dev.molecule
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Slider
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.delay

@Composable
fun MoleculeAudioPlayer(
  player: AudioPlayer,
  title: String? = null,
  subtitle: String? = null,
  visualizer: (@Composable () -> Unit)? = null,
  captions: List<WebVttCue> = emptyList(),
  captionsLabel: String = t("audio.captions", "Captions"),
  defaultMuted: Boolean = false,
  autoPlay: Boolean = false,
  onPlay: () -> Unit = {},
  onPause: () -> Unit = {},
  onEnded: () -> Unit = {},
  onFailure: (Exception) -> Unit = {},
  modifier: Modifier = Modifier,
  captionsLang: String? = null,
  defaultVolume: Float = 1f,
) {
  var playing by remember(player) { mutableStateOf(autoPlay) }
  var muted by remember(player) { mutableStateOf(defaultMuted) }
  val restoreVolume = remember(player, defaultVolume) { defaultVolume.coerceIn(0.01f, 1f) }
  var position by remember(player) { mutableLongStateOf(player.positionMs) }
  var duration by remember(player) { mutableLongStateOf(player.durationMs) }
  var error by remember(player) { mutableStateOf(false) }
  val started by rememberUpdatedState(onPlay)
  val paused by rememberUpdatedState(onPause)
  val ended by rememberUpdatedState(onEnded)
  val failed by rememberUpdatedState(onFailure)
  DisposableEffect(player) { onDispose { player.pause() } }
  LaunchedEffect(player, muted) { player.volume(if (muted) 0f else restoreVolume) }
  LaunchedEffect(player, playing) {
    if (!playing) return@LaunchedEffect
    error = false
    try {
      if (player.durationMs > 0 && player.positionMs >= player.durationMs) player.seek(0)
      player.play()
      started()
      while (true) {
        duration = player.durationMs
        position = player.positionMs
        if (duration > 0 && position >= duration) {
          playing = false
          paused()
          ended()
          break
        }
        delay(100)
      }
    } catch (cancelled: CancellationException) {
      throw cancelled
    } catch (ex: Exception) {
      playing = false
      error = true
      failed(ex)
    }
  }
  val seek = t("audio.seek", "Seek")
  val captionDesc = if (captionsLang.isNullOrBlank()) captionsLabel else "$captionsLabel ($captionsLang)"
  androidx.compose.foundation.layout.Box(modifier) {
    MoleculeCard {
      title?.let { Text(it, style = MaterialTheme.typography.titleLarge) }
      subtitle?.let { Text(it) }
      visualizer?.invoke()
      val text = activeWebVttText(captions, position / 1000.0)
      if (text.isNotEmpty()) {
        Text(
          text,
          Modifier.semantics {
            contentDescription = captionDesc
            liveRegion = LiveRegionMode.Polite
          },
        )
      }
      Slider(
        value = position.toFloat().coerceIn(0f, duration.coerceAtLeast(1).toFloat()),
        onValueChange = {
          player.seek(it.toLong())
          position = it.toLong()
        },
        modifier =
          Modifier.fillMaxWidth().semantics {
            contentDescription = seek
          },
        enabled = duration > 0,
        valueRange = 0f..duration.coerceAtLeast(1).toFloat(),
      )
      Text(mediaTimestamp(position / 1000.0) + " / " + mediaTimestamp(duration / 1000.0))
      Row {
        TextButton({
          if (playing) {
            player.pause()
            playing = false
            onPause()
          } else {
            playing = true
          }
        }) { Text(if (playing) t("audio.pause", "Pause") else t("audio.play", "Play")) }
        TextButton({ muted = !muted }) { Text(if (muted) t("audio.unmute", "Unmute") else t("audio.mute", "Mute")) }
      }
      if (error) Text(t("audio.error", "Unable to play audio"), color = MaterialTheme.colorScheme.error)
    }
  }
}
