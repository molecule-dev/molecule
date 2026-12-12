package dev.molecule

import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.media.MediaDataSource
import android.media.MediaPlayer

class AndroidClipboard(
  private val context: Context,
) : Clipboard {
  private val clipboard = requireNotNull(context.getSystemService(ClipboardManager::class.java))

  override suspend fun write(value: String) = clipboard.setPrimaryClip(ClipData.newPlainText(null, value))

  override suspend fun read() =
    clipboard.primaryClip
      ?.takeIf { it.itemCount > 0 }
      ?.getItemAt(0)
      ?.coerceToText(context)
      ?.toString()
}

private class AudioBytes(
  private val bytes: ByteArray,
) : MediaDataSource() {
  override fun getSize() = bytes.size.toLong()

  override fun close() = Unit

  override fun readAt(
    position: Long,
    buffer: ByteArray,
    offset: Int,
    size: Int,
  ): Int {
    if (position !in 0L until getSize()) return -1
    val count = minOf(size, bytes.size - position.toInt())
    bytes.copyInto(buffer, offset, position.toInt(), position.toInt() + count)
    return count
  }
}

object AndroidAudio : AudioProvider {
  override fun open(bytes: ByteArray): AudioPlayer {
    val player = MediaPlayer()
    try {
      player.setDataSource(AudioBytes(bytes.copyOf()))
      player.prepare()
    } catch (failure: Throwable) {
      player.release()
      throw failure
    }
    return object : AudioPlayer {
      override val positionMs get() = player.currentPosition.toLong()
      override val durationMs get() = player.duration.toLong()

      override suspend fun play() = player.start()

      override fun pause() {
        if (player.isPlaying) player.pause()
      }

      override fun seek(positionMs: Long) = player.seekTo(positionMs.coerceIn(0, durationMs), MediaPlayer.SEEK_CLOSEST)

      override fun volume(level: Float) {
        require(level in 0f..1f)
        player.setVolume(level, level)
      }

      override fun close() = player.release()
    }
  }
}
