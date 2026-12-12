@file:OptIn(kotlinx.coroutines.ExperimentalCoroutinesApi::class)

package dev.molecule
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertTrue

class UploadQueueTest {
  private fun file(name: String) = PickedFile(name, 1, "text/plain") { byteArrayOf(2) }

  private val destination = UploadDestination("https://example.test/submit", parseResponse = { it.uppercase() })

  @Test fun queuedFilesValidateBeforeReadingAndRespectConcurrencyAndRetry() =
    runTest {
      val gate = CompletableDeferred<Unit>()
      var attempts = 0
      val rejected = mutableListOf<String>()
      val completed = mutableListOf<String>()
      val events = UploadEvents(rejected = { item, _ -> rejected.add(item.file.name) }, complete = { completed.add(it.file.name) })
      val options = UploadOptions(destination, FileValidation(10, 1, listOf("text/*"), listOf(".txt"), 2), concurrency = 1, events = events)
      val queue =
        UploadQueue(this, options) { _, file, _, progress ->
          progress(50)
          if (++attempts == 1) {
            gate.await()
            error("offline")
          }
          file.name
        }
      val (a, b) = queue.add(listOf(file("a.txt"), file("bad.bin"), file("b.txt"), file("extra.txt")))
      assertEquals(listOf("bad.bin", "extra.txt"), rejected.toList())
      assertFalse(queue.uploading)
      queue.upload()
      runCurrent()
      assertEquals(UploadStatus.Idle, queue.get(b.id)?.status)
      assertEquals(25, queue.progress)
      gate.complete(Unit)
      runCurrent()
      assertEquals("offline", queue.get(a.id)?.error)
      assertEquals("B.TXT", queue.get(b.id)?.result)
      queue.retryAll()
      runCurrent()
      assertEquals(100, queue.progress)
      assertEquals(listOf("b.txt", "a.txt"), completed.toList())
      queue.destroy()
      assertTrue(queue.files.isEmpty())
      assertFailsWith<IllegalStateException> { queue.add(listOf(file("c.txt"))) }
    }

  @Test fun detachedCallbacksCannotOverwriteNewAttemptsOrStartCancelledFiles() =
    runTest {
      val gate = CompletableDeferred<Unit>()
      val callbacks = mutableListOf<(Int) -> Unit>()
      val queue =
        UploadQueue(this, UploadOptions(destination, autoUpload = true, concurrency = 1)) { _, file, _, progress ->
          callbacks.add(progress)
          gate.await()
          file.name
        }
      val (one, two) = queue.add(listOf(file("first"), file("second")))
      runCurrent()
      queue.cancelAll()
      runCurrent()
      assertEquals(1, callbacks.size)
      assertEquals(UploadStatus.Cancelled, queue.get(two.id)?.status)
      queue.retry(one.id)
      runCurrent()
      callbacks.last()(40)
      callbacks.first()(90)
      assertEquals(40, queue.get(one.id)?.progress)
      queue.remove(one.id)
      gate.complete(Unit)
      runCurrent()
      assertFalse(queue.uploading)
      assertEquals(listOf(two.id), queue.files.map { it.id })
    }
}
