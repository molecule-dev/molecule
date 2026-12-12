@file:OptIn(kotlin.js.ExperimentalWasmJsInterop::class)

package dev.molecule
import kotlinx.coroutines.await
import kotlinx.coroutines.test.runTest
import kotlin.js.Promise
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertIs
import kotlin.test.assertTrue

@JsFun(
  """()=>{
  // Supply timed PCM frames without relying on autoplay or microphone permission.
  const track = new MediaStreamTrackGenerator({kind: 'audio'})
  const writer = track.writable.getWriter()
  const data = Float32Array.from({length: 960}, (_, i) => 0.25 * Math.sin(i * 2 * Math.PI * 500 / 48000))
  let timestamp = 0
  const timer = setInterval(async () => {
    if (track.readyState === 'ended' || writer.desiredSize <= 0) return
    const frame = new AudioData({
      format: 'f32', sampleRate: 48000, numberOfFrames: 960, numberOfChannels: 1, timestamp, data
    })
    timestamp += 20000
    try {
      await writer.write(frame)
    } catch (error) {
      if (track.readyState !== 'ended') throw error
    } finally {
      frame.close()
    }
  }, 20)
  return {writer, timer, stream: new MediaStream([track])}
}""",
)
private external fun syntheticAudio(): JsAny

@JsFun("audio=>audio.stream")
private external fun capture(audio: JsAny): JsAny

@JsFun("audio=>audio.stream.getTracks().every(track=>track.readyState==='ended')")
private external fun ended(audio: JsAny): Boolean

@JsFun("async audio=>{clearInterval(audio.timer);audio.writer.releaseLock()}")
private external fun closeAudio(audio: JsAny): Promise<JsAny?>

@JsFun("ms=>new Promise(resolve=>setTimeout(resolve,ms))")
private external fun audioTick(ms: Int): Promise<JsAny?>

class BrowserRecordingTest {
  @Test fun browserEncodesAudioFreezesDuringPauseAndReleasesTracks() =
    runTest {
      val audio = syntheticAudio()
      val session = MediaSession(capture(audio), "audio/webm")
      try {
        audioTick(450).await<JsAny?>()
        session.pause()
        val duration = session.getDurationSeconds()
        assertTrue(duration > 0, "Recording duration did not advance")
        audioTick(100).await<JsAny?>()
        assertEquals(duration, session.getDurationSeconds())
        session.resume()
        audioTick(350).await<JsAny?>()
        session.stop()
        session.stop()
        val result = assertIs<RecordingResult.Recorded>(session.result.await())
        assertTrue(ended(audio), "Capture still active")
        assertTrue(result.recording.mimeType.startsWith("audio/webm"), result.recording.mimeType)
        assertEquals("recording.webm", result.recording.file.name)
        val bytes = result.recording.bytes()
        assertTrue(bytes.size > 128, "Encoded only ${bytes.size} bytes")
        assertEquals(listOf(0x1a, 0x45, 0xdf, 0xa3), bytes.take(4).map { it.toInt() and 255 })
      } finally {
        session.discard()
        closeAudio(audio).await<JsAny?>()
      }
    }

  @Test fun discardSuppressesPendingStopAndReleasesCaptureImmediately() =
    runTest {
      val audio = syntheticAudio()
      try {
        val session = MediaSession(capture(audio), "audio/unknown")
        session.stop()
        session.discard()
        assertTrue(ended(audio), "Capture still active")
        audioTick(100).await<JsAny?>()
        assertEquals(RecordingResult.Discarded, session.result.await())
      } finally {
        closeAudio(audio).await<JsAny?>()
      }
    }
}
