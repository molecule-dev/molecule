package dev.molecule

import kotlinx.coroutines.runBlocking
import java.nio.file.Files
import kotlin.test.Test
import kotlin.test.assertContentEquals
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertTrue

class FilePickerTest {
  @Test fun selectionsRespectAcceptMultiplicityAndRejectedMetadata() {
    val image = PickedFile("pic.PNG", 32, "image/png") { error("unexpected read") }
    val text = PickedFile("notes.txt", 8, "text/plain") { error("unexpected read") }
    val files = listOf(text, image)
    assertEquals(listOf(image), FilePickerOptions("image/*").select(files))
    assertEquals(listOf(image), FilePickerOptions(".png").select(files))
    assertEquals(listOf(text), FilePickerOptions("TEXT/PLAIN,image/png").select(files))
    assertEquals(files, FilePickerOptions(".TXT, image/*", true).select(files))
    assertTrue(FilePickerOptions("image/*", maxSize = 31).select(files).isEmpty())
    assertEquals(files, FilePickerOptions("image/*", true, true).select(files))
    assertEquals(listOf(image), FilePickerOptions("image/*", maxSize = 32).select(files))
  }

  @Test fun desktopReadsOriginalBytesAndRejectsChangedFiles() {
    val path = Files.createTempFile("upload", ".txt")
    try {
      runBlocking {
        val bytes = byteArrayOf(-1, 0, 1, 7)
        Files.write(path, bytes)
        val file = localFile(path)
        assertEquals(path.fileName.toString(), file.name)
        assertEquals("text/plain", file.type)
        assertFailsWith<IllegalArgumentException> { file.bytes(3) }
        assertContentEquals(bytes, file.bytes(4))
        Files.write(path, bytes + byteArrayOf(2))
        assertFailsWith<IllegalArgumentException> { file.bytes(5) }
      }
    } finally {
      Files.delete(path)
    }
  }
}
