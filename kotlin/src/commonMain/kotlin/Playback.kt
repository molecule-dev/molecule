package dev.molecule

import androidx.compose.foundation.Canvas
import androidx.compose.foundation.clickable
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Slider
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.key
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.semantics.ProgressBarRangeInfo
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.progressBarRangeInfo
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.setProgress
import androidx.compose.ui.unit.Dp
import kotlin.math.abs
import kotlin.math.roundToInt

fun mediaTimestamp(
  seconds: Double,
  showHours: Boolean = true,
): String {
  val total = seconds.takeIf { it.isFinite() && it >= 0 }?.toLong() ?: 0
  val mins = total / 60
  val prefix = if (showHours && mins >= 60)"${mins / 60}:${(mins % 60).toString().padStart(2,'0')}" else mins.toString()
  return "$prefix:${(total % 60).toString().padStart(2,'0')}"
}

data class Chapter(
  val id: String,
  val title: String,
  val startTime: Double,
  val thumbnail: (@Composable () -> Unit)? = null,
)

fun activeChapter(
  chapters: List<Chapter>,
  currentTime: Double,
) = chapters.indexOfLast { it.startTime <= currentTime }

@Composable
fun MoleculeChapterList(
  chapters: List<Chapter>,
  currentTime: Double,
  onSeek: ((Double) -> Unit)? = null,
  rowTrailing: (@Composable (Chapter) -> Unit)? = null,
) {
  val active = activeChapter(chapters, currentTime)
  val label = t("chapterList.aria.region", "Chapters")
  val gap = LocalTokens.current.gap
  Column(Modifier.fillMaxWidth().semantics { contentDescription = label }) {
    if (chapters.isEmpty())Text(t("chapterList.empty", "No chapters available for this episode."))
    chapters.forEachIndexed { index, chapter ->
      key(chapter.id) {
        val stamp = mediaTimestamp(chapter.startTime)
        val seek = t("chapterList.aria.seek", "Jump to {{title}} at {{timestamp}}", mapOf("title" to chapter.title, "timestamp" to stamp))
        val click = if (onSeek != null)Modifier.clickable(onClickLabel = seek) { onSeek(chapter.startTime) } else Modifier
        Row(
          Modifier
            .fillMaxWidth()
            .then(click)
            .semantics(mergeDescendants = true) { selected = index == active }
            .padding(vertical = gap / 2),
          horizontalArrangement = Arrangement.spacedBy(gap),
          verticalAlignment = Alignment.CenterVertically,
        ) {
          if (chapter.thumbnail != null) {
            val alt = t("chapterList.aria.thumbnail", "Thumbnail for {{title}}", mapOf("title" to chapter.title))
            Box(Modifier.semantics { contentDescription = alt }) { chapter.thumbnail.invoke() }
          }
          Text(stamp, style = MaterialTheme.typography.labelMedium)
          Text(chapter.title, Modifier.weight(1f))
          if (index == active)Text(t("chapterList.current", "Now playing"), color = MaterialTheme.colorScheme.primary)
          rowTrailing?.invoke(chapter)
        }
      }
    }
  }
}

@Composable
fun MoleculeTransportBar(
  isPlaying: Boolean,
  onPlayToggle: () -> Unit,
  onStop: () -> Unit,
  isRecording: Boolean = false,
  canStop: Boolean = true,
  canSkip: Boolean = true,
  loop: Boolean = false,
  onSkipBack: (() -> Unit)? = null,
  onSkipForward: (() -> Unit)? = null,
  onRecordToggle: (() -> Unit)? = null,
  onLoopToggle: (() -> Unit)? = null,
  timeDisplay: (@Composable () -> Unit)? = null,
  extras: (@Composable () -> Unit)? = null,
) {
  val label = t("transportBar.aria.region", "Playback transport controls")
  Row(
    Modifier.horizontalScroll(rememberScrollState()).semantics {
      contentDescription = label
    },
    verticalAlignment = Alignment.CenterVertically,
  ) {
    if (onSkipBack != null)TextButton(onSkipBack, enabled = canSkip) { Text(t("transportBar.aria.skipBack", "Skip backward")) }
    TextButton(onPlayToggle) { Text(if (isPlaying)t("transportBar.aria.pause", "Pause") else t("transportBar.aria.play", "Play")) }
    TextButton(onStop, enabled = canStop) { Text(t("transportBar.aria.stop", "Stop")) }
    if (onSkipForward != null)TextButton(onSkipForward, enabled = canSkip) { Text(t("transportBar.aria.skipForward", "Skip forward")) }
    if (onRecordToggle != null) {
      TextButton(onRecordToggle, Modifier.semantics { selected = isRecording }) {
        Text(if (isRecording)t("transportBar.aria.stopRecording", "Stop recording") else t("transportBar.aria.record", "Record"))
      }
    }
    if (onLoopToggle != null) {
      TextButton(onLoopToggle, Modifier.semantics { selected = loop }) {
        Text(if (loop)t("transportBar.aria.loopOn", "Disable loop") else t("transportBar.aria.loopOff", "Enable loop"))
      }
    }
    timeDisplay?.invoke()
    extras?.invoke()
  }
}

data class PlayingTrack(
  val id: String,
  val title: String,
  val artist: String,
  val artwork: (@Composable () -> Unit)? = null,
)

private fun Double.safeDuration() = if (isFinite() && this > 0)this else 0.0

@Composable
fun MoleculeNowPlayingBar(
  track: PlayingTrack?,
  isPlaying: Boolean,
  currentTime: Double,
  duration: Double,
  onPlay: () -> Unit,
  onPause: () -> Unit,
  onSeek: (Double) -> Unit,
  onNext: (() -> Unit)? = null,
  onPrev: (() -> Unit)? = null,
  volume: Float? = null,
  onVolumeChange: ((Float) -> Unit)? = null,
  trailing: (@Composable () -> Unit)? = null,
) {
  if (track == null) {
    Text(t("nowPlaying.empty", "Nothing playing"))
    return
  }
  val total = duration.safeDuration()
  val time = currentTime.safeDuration().coerceAtMost(total)
  val args = mapOf("title" to track.title)
  val label = t("nowPlaying.aria.region", "Now playing: {{title}}", args)
  val gap = LocalTokens.current.gap
  Column(Modifier.semantics { contentDescription = label }) {
    Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(gap), verticalAlignment = Alignment.CenterVertically) {
      if (track.artwork != null) {
        val alt = t("nowPlaying.aria.artwork", "Artwork for {{title}}", args)
        Box(Modifier.semantics { contentDescription = alt }) { track.artwork.invoke() }
      }
      Column(Modifier.weight(1f)) {
        Text(track.title, style = MaterialTheme.typography.titleMedium)
        Text(track.artist)
      }
      trailing?.invoke()
    }
    Row(Modifier.horizontalScroll(rememberScrollState()), verticalAlignment = Alignment.CenterVertically) {
      if (onPrev != null)TextButton(onPrev) { Text(t("nowPlaying.aria.prev", "Previous track")) }
      TextButton(if (isPlaying)onPause else onPlay) {
        Text(if (isPlaying)t("nowPlaying.aria.pause", "Pause") else t("nowPlaying.aria.play", "Play"))
      }
      if (onNext != null)TextButton(onNext) { Text(t("nowPlaying.aria.next", "Next track")) }
      Text(mediaTimestamp(time, false) + " / " + mediaTimestamp(total, false))
    }
    val seek = t("nowPlaying.aria.seek", "Seek")
    Slider(if (total == 0.0)0f else (time / total).toFloat(), {
      onSeek(it * total)
    }, Modifier.semantics { contentDescription = seek }, enabled = total > 0)
    if (volume != null && onVolumeChange != null) {
      val volumeLabel = t("nowPlaying.aria.volume", "Volume")
      Slider(volume.coerceIn(0f, 1f), onVolumeChange, Modifier.semantics { contentDescription = volumeLabel })
    }
  }
}

data class WaveformRegion(
  val id: String,
  val startTime: Double,
  val duration: Double,
  val color: Color? = null,
)

fun seekTimeFromClick(
  x: Float,
  width: Float,
  duration: Double,
): Double {
  if (!x.isFinite() || !width.isFinite() || width <= 0)return 0.0
  return (x / width).coerceIn(0f, 1f) * duration.safeDuration()
}

@Composable
fun MoleculeAudioWaveform(
  peaks: List<Float>,
  duration: Double,
  currentTime: Double = 0.0,
  regions: List<WaveformRegion> = emptyList(),
  height: Dp = LocalTokens.current.control * 2,
  progressColor: Color = MaterialTheme.colorScheme.primary,
  waveColor: Color = MaterialTheme.colorScheme.outline,
  onSeek: ((Double) -> Unit)? = null,
) {
  if (peaks.isEmpty()) {
    Text(t("audioWaveform.empty", "No waveform data available."))
    return
  }
  val label = t("audioWaveform.aria.region", "Audio waveform")
  val total = duration.safeDuration()
  val current = currentTime.safeDuration().coerceAtMost(total)
  val input =
    if (onSeek == null || total == 0.0) {
      Modifier
    } else {
      Modifier
        .pointerInput(onSeek, total) {
          detectTapGestures { onSeek(seekTimeFromClick(it.x, size.width.toFloat(), total)) }
        }.semantics {
          progressBarRangeInfo = ProgressBarRangeInfo(current.toFloat(), 0f..total.toFloat())
          setProgress {
            onSeek(it.toDouble().coerceIn(0.0, total))
            true
          }
        }
    }
  Canvas(
    Modifier
      .fillMaxWidth()
      .height(height)
      .semantics { contentDescription = label }
      .then(input),
  ) {
    fun x(time: Double) = if (total == 0.0)0f else (time.safeDuration().coerceAtMost(total) / total).toFloat() * size.width
    for (region in regions) {
      val start = x(region.startTime)
      val end = x(region.startTime + region.duration)
      if (end > start)drawRect(region.color ?: progressColor.copy(alpha = 0.15f), Offset(start, 0f), Size(end - start, size.height))
    }
    val bins = peaks.size.coerceAtMost(size.width.roundToInt().coerceAtLeast(1))
    val width = size.width / bins
    for (i in 0 until bins) {
      val first = i.toLong() * peaks.size / bins
      val after = (i + 1L) * peaks.size / bins
      var value = 0f
      for (index in first.toInt() until after.toInt()) {
        val peak = peaks[index]
        if (peak.isFinite())value = maxOf(value, abs(peak).coerceAtMost(1f))
      }
      val pos = (i + 0.5f) * width
      val delta = value * center.y
      drawLine(
        if (pos <=
          x(current)
        ) {
          progressColor
        } else {
          waveColor
        },
        Offset(pos, center.y - delta),
        Offset(pos, center.y + delta),
        width * 0.8f,
      )
    }
  }
}
