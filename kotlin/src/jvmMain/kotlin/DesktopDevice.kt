package dev.molecule

import java.awt.Toolkit
import java.awt.datatransfer.DataFlavor
import java.awt.datatransfer.StringSelection
import javax.sound.sampled.AudioSystem
import javax.sound.sampled.Clip
import javax.sound.sampled.FloatControl
import kotlin.math.log10

object DesktopClipboard : Clipboard {
  private val system get() = Toolkit.getDefaultToolkit().systemClipboard

  override suspend fun write(value: String) = system.setContents(StringSelection(value), null)

  override suspend fun read(): String? =
    if (system.isDataFlavorAvailable(DataFlavor.stringFlavor)) system.getData(DataFlavor.stringFlavor) as String else null
}

private class DesktopClip(
  private val clip: Clip,
) : AudioPlayer {
  override val positionMs get() = clip.microsecondPosition / 1000
  override val durationMs get() = clip.microsecondLength / 1000

  override suspend fun play() {
    if (clip.framePosition == clip.frameLength) clip.framePosition = 0
    clip.start()
  }

  override fun pause() = clip.stop()

  override fun seek(positionMs: Long) {
    clip.microsecondPosition = positionMs.coerceIn(0, durationMs) * 1000
  }

  override fun volume(level: Float) {
    require(level in 0f..1f)
    val gain = clip.getControl(FloatControl.Type.MASTER_GAIN) as FloatControl
    gain.value = (20 * log10(level)).coerceIn(gain.minimum, gain.maximum)
  }

  override fun close() = clip.close()
}

object DesktopAudio : AudioProvider {
  override fun open(bytes: ByteArray): AudioPlayer =
    AudioSystem.getAudioInputStream(bytes.inputStream()).use { input ->
      val clip = AudioSystem.getClip()
      try {
        clip.open(input)
        DesktopClip(clip)
      } catch (failure: Throwable) {
        clip.close()
        throw failure
      }
    }
}
